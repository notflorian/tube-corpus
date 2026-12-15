import type { BatchProvider } from '../domain/dashboard';
import { isVideoId } from '../domain/identity';
import { isOpaqueId, parseJobOptions } from '../domain/jobs';
import { check, isRecord } from '../domain/validation';
import type { JobRunner } from '../jobs/runner';
import { CatalogError } from '../providers/catalog-error';
import { openCorpusStore, type CorpusStore } from '../storage/corpus-store';
import { StorageError } from '../storage/errors';

const stepAlarm = 'channel-step';
const commandAlarm = 'channel-command';

export function installCoordinator(createRunner: (store: CorpusStore) => JobRunner,
  provider: BatchProvider, configured: () => boolean) {
  let instance: Promise<JobRunner> | undefined;
  function runner() {
    return instance ??= openCorpusStore({ indexedDB }).then(createRunner).catch(error => {
      instance = undefined;
      throw error;
    });
  }

  // The lock supplements durable claims while a live provider is unwinding an abort.
  // Arm recovery before I/O, then replace it with the deadline read from IndexedDB.
  async function wake() {
    await navigator.locks.request(stepAlarm, { ifAvailable: true }, async lock => {
      if (!lock) {
        await chrome.alarms.create(commandAlarm, { when: Date.now() + 30_000 });
        return;
      }
      await chrome.alarms.create(stepAlarm, { when: Date.now() + 60_000 });
      const jobs = await runner();
      try {
        const next = await jobs.step();
        if (next === null) await chrome.alarms.clear(stepAlarm);
        else await chrome.alarms.create(stepAlarm, { when: next });
      } finally {
        await jobs.waitForCleanup();
      }
    });
  }

  async function command({ action, jobId, videoId, channelId, options, newJobId, input, individual }: Record<string, unknown>) {
    if (action === 'wake') {
      await wake();
      return { ok: true };
    }
    if (action === 'dashboard') {
      check(jobId === undefined || isOpaqueId(jobId), 'jobId', 'must be an identifier');
      return { ...await (await runner()).dashboard(jobId), provider, configured: configured() };
    }
    check(isOpaqueId(jobId), 'jobId', 'must be an identifier');
    const jobs = await runner();
    if (action === 'progress') return jobs.progress(jobId);

    const history = await jobs.listJobs();
    const target = history.find(j => j.jobId === jobId);
    if (action === 'resume' || action === 'retry') {
      check(target?.options.provider === provider, 'provider', 'unavailable');
    }
    if (['start', 'launch', 'resume', 'retry'].includes(String(action))
      && history.some(j => j.status === 'running' && j.jobId !== jobId)) {
      throw new StorageError('conflict', 'Another job is running.');
    }

    // Independent of the step alarm: an overlapping idle step cannot erase a newly committed start.
    await chrome.alarms.create(commandAlarm, { when: Date.now() + 60_000 });
    let reportId = jobId;
    switch (action) {
      case 'launch':
      case 'start': {
        const parsed = parseJobOptions(options);
        check(parsed.provider === provider, 'provider', 'unavailable');
        if (action === 'launch') {
          check(typeof input === 'string' && typeof individual === 'boolean' && !target, 'launch', 'invalid input');
          if (!configured()) throw new CatalogError('invalid_configuration');
          await jobs.launch(jobId, input, individual, { ...parsed, provider });
        } else {
          check(typeof channelId === 'string', 'start', 'requires a channel');
          await jobs.start(jobId, channelId, { ...parsed, provider });
        }
        break;
      }
      case 'pause': await jobs.pause(jobId); break;
      case 'cancel': await jobs.cancel(jobId); break;
      case 'resume': await jobs.resume(jobId); break;
      case 'retry':
        check(isVideoId(videoId), 'videoId', 'must be a video ID');
        check(newJobId === undefined || isOpaqueId(newJobId), 'newJobId', 'must be an identifier');
        await jobs.retry(jobId, videoId, newJobId);
        if (newJobId) reportId = newJobId;
        break;
      default: throw new Error('Unknown command');
    }
    await chrome.alarms.create(commandAlarm, { when: Date.now() });
    return jobs.progress(reportId);
  }

  function recover() {
    // Leave the prearmed alarm intact on a storage failure. Never log the exception.
    void wake().catch(() => undefined);
  }

  chrome.runtime.onInstalled.addListener(recover);
  chrome.runtime.onStartup.addListener(recover);
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === stepAlarm || name === commandAlarm) recover();
  });
  chrome.action.onClicked.addListener(() => {
    void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
  });
  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('dashboard.html')
      || !isRecord(message) || message.type !== 'jobs') return;
    const result = ['dashboard', 'progress', 'wake'].includes(String(message.action)) ? command(message)
      : navigator.locks.request('job-command', {}, () => command(message));
    void result.then(respond, error => respond({
      ...(error instanceof CatalogError && error.retryAt ? { retryAt: error.retryAt } : {}),
      error: error instanceof StorageError || error instanceof CatalogError ? error.code : 'command_failed',
    }));
    return true;
  });
  return {
    async hasRunningJob() {
      return (await (await runner()).listJobs()).some(job => job.status === 'running');
    },
  };
}
