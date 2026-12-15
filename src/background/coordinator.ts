import { isVideoId } from '../domain/identity';
import { isOpaqueId, parseJobOptions } from '../domain/jobs';
import { check, isRecord } from '../domain/validation';
import type { JobRunner } from '../jobs/runner';
import { CatalogError } from '../providers/catalog-error';
import { openCorpusStore, type CorpusStore } from '../storage/corpus-store';
import { StorageError } from '../storage/errors';

const stepAlarm = 'channel-step';
const commandAlarm = 'channel-command';

export function installCoordinator(createRunner: (store: CorpusStore) => JobRunner) {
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

  async function command({ action, jobId, videoId, channelId, options, newJobId }: Record<string, unknown>) {
    if (action === 'wake') {
      await wake();
      return { ok: true };
    }
    check(isOpaqueId(jobId), 'jobId', 'must be an identifier');
    const jobs = await runner();
    if (action === 'progress') return jobs.progress(jobId);

    // Independent of the step alarm: an overlapping idle step cannot erase a newly committed start.
    await chrome.alarms.create(commandAlarm, { when: Date.now() + 60_000 });
    let reportId = jobId;
    switch (action) {
      case 'start': {
        const parsed = parseJobOptions(options);
        check(typeof channelId === 'string' && parsed.provider, 'start', 'requires a channel and provider');
        await jobs.start(jobId, channelId, { ...parsed, provider: parsed.provider });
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
    recover();
  });
  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('dashboard.html')
      || !isRecord(message) || message.type !== 'jobs') return;
    void command(message).then(respond, error => respond({
      error: error instanceof StorageError || error instanceof CatalogError ? error.code : 'command_failed',
    }));
    return true;
  });
}
