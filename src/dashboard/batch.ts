import { inputTimeoutMs, type DashboardCommand, type DashboardState } from '../domain/dashboard';
import { parseJobOptions } from '../domain/jobs';
import { CatalogError } from '../providers/catalog-error';
import { parseChannelInput, parseVideoInput } from '../providers/youtube-input';
import { download } from './download';

const element = (id: string) => document.getElementById(id)!;
const input = (id: string) => element(id) as HTMLInputElement;
const button = (id: string) => element(id) as HTMLButtonElement;
const history = element('history') as HTMLSelectElement;
const provider = element('provider') as HTMLSelectElement;
const batch = element('batch') as HTMLFieldSetElement;
const notice = element('notice');
let state: DashboardState;
let busy = false;
let revision = 0;
let polling = false;
let renderedRows = '';

class Feedback extends Error {}

function guidance(code: string, demo: boolean) {
  if (!code) return '';
  if (demo && code === 'auth_required') return 'Simulated sign-in interruption. Click Resume without signing in.';
  if (demo && code === 'local_input_missing') return 'Simulated missing file. Retry this video after the run finishes.';
  switch (code) {
    case 'auth_required': case 'invalid_configuration': return 'Apply the API key and authorized files again, then resume.';
    case 'restricted': case 'consent_refused': return 'Stop until access is authorized. Rescan after restrictions change.';
    case 'quota_exhausted': case 'quota_exceeded': case 'rate_limited': return 'Wait for quota or the cooldown to expire before resuming.';
    case 'deferred_live': return 'Rescan after the broadcast ends.';
    case 'unavailable': return 'Check video availability and rescan.';
    case 'language_unavailable': return 'Start a new scan with another language or allow fallback.';
    case 'invalid_input': case 'missing_selection': case 'not_found':
      return 'Check the current video and caption files, then start a scan with completed tracks refreshed.';
    case 'selection_changed':
    case 'incompatible_track': return 'Start a new scan with compatible languages or explicitly refresh completed tracks.';
    case 'local_input_missing': return 'Apply a file named VIDEO_ID.json and retry.';
    case 'conflict': case 'illegal_transition': return 'Refresh and check the running collection.';
    case 'invalid_page_token': case 'repeated_page_token': return 'Cancel and rescan from the beginning.';
    case 'disabled': return 'This provider is unavailable in this build.';
    default: return new CatalogError(code as CatalogError['code']).message || 'Check inputs and access, then refresh.';
  }
}

async function command(message: DashboardCommand) {
  const response = await chrome.runtime.sendMessage({ type: 'jobs', ...message });
  if (!response || typeof response.error === 'string') {
    const deadline = response?.retryAt ? ' Retry after ' + new Date(response.retryAt).toLocaleString() : '';
    throw new Feedback(guidance(response?.error ?? 'command_failed', state?.provider === 'synthetic') + deadline);
  }
  return response;
}

async function refresh(jobId = state?.current?.jobId) {
  const token = ++revision;
  const next: DashboardState = await command({ action: 'dashboard', jobId });
  if (revision !== token) return;
  state = next;
  render();
}

function render() {
  const { current: job, configured } = state;
  button('refresh').disabled = false;
  const demo = state.provider === 'synthetic';
  if (demo && provider.value !== 'synthetic') {
    provider.options[0] = new Option('Synthetic demo', 'synthetic', true, true);
  }
  element('inputs').hidden = demo;
  element('access').textContent = demo ? 'Offline demo · Use @synthetic. No sign-in or files required.'
    : configured ? 'Local inputs ready in worker memory.' : 'Inputs unavailable. Apply your key and files before starting or resuming.';
  const running = state.history.some(j => j.status === 'running');
  const closed = job?.status === 'finished' || job?.status === 'cancelled';
  const eligible = configured && job?.options.provider === state.provider;
  const historyOptions = state.history.map(j => new Option(
    j.channelId + ' · ' + j.status + ' · ' + new Date(j.createdAt).toLocaleString(), j.jobId, false, j.jobId === job?.jobId));
  if (history.options.length !== historyOptions.length || historyOptions.some((o, i) =>
    o.text !== history.options[i].text || o.value !== history.options[i].value)) {
    history.replaceChildren(...historyOptions);
  }
  history.value = job?.jobId ?? '';
  history.disabled = !job;
  button('apply').disabled = running;
  button('start').disabled = running || !configured;
  button('pause').disabled = job?.status !== 'running';
  button('cancel').disabled = !job || closed;
  button('resume').disabled = !eligible || running || closed;
  button('rescan').disabled = !eligible || running || !closed;
  button('export').disabled = !job;
  const summary = element('summary');
  document.querySelector('table')!.hidden = !job?.rows.length;
  element('recovery').textContent = '';
  if (!job) {
    summary.textContent = 'No saved collections. Choose a source and start a scan.';
    return;
  }
  const { counts, discovered, options, settled } = job;
  const exportable = job.rows.filter(row => row.track).length;
  const active = job.rows.find(row => row.status === 'running')?.videoId;
  const detail = Object.entries(counts).filter(([, n]) => n).map(([status, n]) => n + ' ' + status).join(' · ');
  const text = [
    job.status + ' · ' + (job.allSuccessful ? 'Complete coverage' : 'Partial coverage'),
    discovered + ' unique videos · Inventory ' + (job.discoveryComplete ? 'complete' : 'incomplete')
      + (job.limited ? ' · Limited run' : '') + (options.limit ? ' · Limit ' + options.limit : ''),
    settled + ' settled · ' + counts.completed + ' completed · ' + (discovered - counts.completed) + ' unresolved',
    exportable + ' selected for export (validated when saved)',
    detail, active ? 'Current video ' + active : '',
    job.retryAt ? 'Next retry deadline ' + new Date(job.retryAt).toLocaleString() : '',
  ].filter(Boolean).join('\n');
  if (summary.textContent !== text) summary.textContent = text;
  if (job.error) element('recovery').textContent = job.error + ' · ' + guidance(job.error, demo);
  const rowState = JSON.stringify([job.jobId, job.status, eligible, running, job.rows]);
  if (renderedRows === rowState) return;
  renderedRows = rowState;
  const tbody = document.querySelector('tbody')!;
  const focused = document.activeElement;
  const focusId = focused && tbody.contains(focused) ? focused.id : '';
  const fragment = document.createDocumentFragment();
  for (const row of job.rows) {
    const tr = document.createElement('tr');
    fragment.append(tr);
    tr.insertCell().textContent = row.videoId;
    tr.insertCell().textContent = row.status;
    const reason = row.reason ?? (['restricted', 'deferred_live', 'unavailable'].includes(row.status) ? row.status : '');
    tr.insertCell().textContent = row.track
      ? row.track.language + ' · ' + row.track.source + (row.fallback ? ' · fallback' : '') + (row.reused ? ' · reused' : '')
      : reason ? reason + ' · ' + guidance(reason, demo) : '—';
    const action = tr.insertCell();
    const control = document.createElement('button');
    control.id = 'action-' + row.videoId;
    if (row.track) {
      control.textContent = 'Download Markdown';
      control.onclick = () => save(job.jobId, row.videoId);
    } else if (row.retryable) {
      control.textContent = 'Retry';
      control.disabled = row.reason === 'malformed_response' || !eligible || (running && job.status !== 'running');
      control.onclick = () => run(async () => {
        const newJobId = closed ? crypto.randomUUID() : undefined;
        await command({ action: 'retry', jobId: job.jobId, videoId: row.videoId, newJobId });
        await refresh(newJobId ?? job.jobId);
      });
    } else continue;
    control.setAttribute('aria-label', control.textContent + ' ' + row.videoId);
    action.append(control);
  }
  tbody.replaceChildren(fragment);
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}

async function run(task: () => Promise<void>) {
  if (busy) return;
  busy = true;
  revision++;
  batch.disabled = true;
  notice.textContent = 'Working…';
  try {
    await task();
    if (notice.textContent === 'Working…') notice.textContent = '';
  } catch (error) {
    if (state) {
      try { await refresh(); }
      catch { history.value = state.current?.jobId ?? ''; }
    }
    notice.textContent = error instanceof Feedback || error instanceof CatalogError ? error.message : 'Operation failed. Refresh and try again.';
  } finally {
    busy = false;
    batch.disabled = false;
    if (!state) {
      for (const control of batch.querySelectorAll('button')) control.disabled = control.id !== 'refresh';
    }
  }
}

async function applyInputs() {
  const key = input('key').value.trim();
  const files = Array.from(input('files').files ?? []);
  input('key').value = '';
  input('files').value = '';
  if (!key || !files.length) throw new Feedback('Select both a Data API key and authorized files.');
  const deadline = Date.now() + inputTimeoutMs;
  const worker = (await navigator.serviceWorker.getRegistration())?.active;
  if (!worker) throw new Feedback('Reopen the extension and apply inputs again.');
  const { port1, port2 } = new MessageChannel();
  try {
    await new Promise<void>((resolve, reject) => {
      const remaining = deadline - Date.now();
      const expired = () => reject(new Feedback('Worker unavailable. Reopen and apply inputs again.'));
      if (remaining <= 0) return expired();
      const timeout = setTimeout(expired, remaining);
      port1.onmessage = ({ data }) => {
        if (data === 'ready' && Date.now() < deadline) return port1.postMessage({ key, files });
        clearTimeout(timeout);
        if (data === true) resolve();
        else if (data === 'busy') reject(new Feedback('Inputs unchanged. Wait for the command to finish, pause any running collection and apply inputs again.'));
        else if (data === 'ready' || data === 'expired') expired();
        else reject(new Feedback('Check the API key format and use one VIDEO_ID.json per video.'));
      };
      worker.postMessage({ type: 'local-inputs', deadline }, [port2]);
    });
  } finally {
    port1.close();
  }
  await refresh();
}

async function launch(rescan: boolean) {
  const jobId = 'batch-' + crypto.randomUUID();
  const individual = !rescan && !!input('individual').value.trim();
  const value = rescan ? state.current!.channelId : input(individual ? 'individual' : 'channel').value.trim();
  const selector = individual ? null : parseChannelInput(value);
  const source = selector ? ('id' in selector ? selector.id : selector.forHandle) : parseVideoInput(value).url;
  let options;
  try {
    options = parseJobOptions(rescan ? {
      ...state.current!.options, refreshCompleted: false, refreshVideoIds: undefined, limit: undefined,
    } : {
      preferredLanguages: input('languages').value.split(',').map(tag => tag.trim()).filter(Boolean),
      requestedLanguage: input('requested').value.trim() || undefined,
      allowFallback: input('fallback').checked, refreshCompleted: input('replace').checked,
      limit: input('limit').checked ? 10 : undefined,
    });
  } catch {
    throw new Feedback('Use unique language tags such as fr, en or fr-CA.');
  }
  await command({ action: 'launch', jobId, input: source, individual, options: { ...options, provider: state.provider } });
  await refresh(jobId);
}

function save(jobId: string, videoId?: string) {
  return run(async () => {
    try {
      notice.textContent = await download(jobId, input('alternates').checked, videoId);
    } catch (error) {
      throw new Feedback(error instanceof DOMException && error.name === 'AbortError' ? 'Export cancelled.'
        : 'Export failed. Check track validity, folder access and disk space. Discard any folder without a valid coverage.json.');
    }
  });
}

button('apply').onclick = () => run(applyInputs);
button('start').onclick = () => run(() => launch(false));
button('rescan').onclick = () => run(() => launch(true));
button('export').onclick = () => save(state.current!.jobId);
history.onchange = () => run(() => refresh(history.value));
button('refresh').onclick = () => run(() => refresh());
for (const action of ['pause', 'resume', 'cancel'] as const) {
  button(action).onclick = () => run(async () => {
    const jobId = state.current!.jobId;
    await command({ action, jobId });
    await refresh(jobId);
  });
}

void run(() => refresh());
setInterval(async () => {
  if (busy || polling || !state || document.hidden || !state.history.some(j => j.status === 'running')) return;
  polling = true;
  try { await refresh(); }
  catch { if (!busy) notice.textContent = 'Could not read progress. Click Refresh.'; }
  finally { polling = false; }
}, 1000);
