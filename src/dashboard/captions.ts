import { isVideoId } from '../domain/identity';
import { ChromeCaptionAuthorization } from '../providers/caption-authorization';
import type { CaptionProvider } from '../providers/caption-contract';
import { LocalCaptionProvider } from '../providers/local-captions';
import { YoutubeCaptionProvider } from '../providers/youtube-captions';

const video = document.querySelector<HTMLInputElement>('#video')!;
const file = document.querySelector<HTMLInputElement>('#file')!;
const output = document.querySelector<HTMLElement>('#result')!;
const download = document.querySelector<HTMLButtonElement>('#download')!;
const authorize = document.querySelector<HTMLButtonElement>('#authorize')!;
const importFile = document.querySelector<HTMLButtonElement>('#import')!;
const authorization = new ChromeCaptionAuthorization();
const youtube = new YoutubeCaptionProvider({ authorization });
let authorized = false;

async function acquire(create: () => Promise<CaptionProvider> | CaptionProvider) {
  const videoId = video.value.trim();
  if (!isVideoId(videoId)) {
    output.textContent = 'Enter the 11-character video ID.';
    return;
  }
  video.disabled = file.disabled = importFile.disabled = download.disabled = authorize.disabled = true;
  output.textContent = 'Reading caption track…';
  try {
    const provider = await create();
    const result = await provider.acquire({ videoId }, {}, new AbortController().signal);
    output.textContent = JSON.stringify(result, null, 2);
    if (result.status === 'auth_required') authorized = false;
  } catch {
    output.textContent = 'Unable to read the selected source.';
  } finally {
    video.disabled = file.disabled = importFile.disabled = authorize.disabled = false;
    download.disabled = !authorized;
  }
}

importFile.addEventListener('click', () => {
  const selected = file.files?.[0];
  if (!selected) {
    output.textContent = 'Select an authorized JSON cue file.';
    return;
  }
  void acquire(async () => new LocalCaptionProvider({
    format: 'json',
    text: new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()),
  }));
});

authorize.addEventListener('click', async () => {
  authorize.disabled = importFile.disabled = download.disabled = true;
  try {
    const status = await authorization.authorize();
    authorized = status === 'authorized';
    output.textContent = status;
  } finally {
    authorize.disabled = importFile.disabled = false;
    download.disabled = !authorized;
  }
});

download.addEventListener('click', () => {
  void acquire(() => youtube);
});
