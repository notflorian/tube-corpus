import { resolve } from 'node:path';
import { chromium, expect, test as base, type Page, type Worker } from '@playwright/test';

const homeUrl = 'https://www.youtube.com/';
const watchUrl = 'https://www.youtube.com/watch?v=EXAMPLE0001';
const test = base.extend<{ extensionWorker: Worker; dashboard: Page }>({
  context: async ({}, use) => {
    const extensionPath = resolve('dist');
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--enable-unsafe-extension-debugging',
      ],
    });
    try {
      await context.route(/^https?:/, async (route) => {
        if (route.request().isNavigationRequest() && [homeUrl, watchUrl].includes(route.request().url())) {
          await route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><title>Synthetic YouTube page</title>',
          });
        } else {
          await route.abort();
        }
      });
      await use(context);
    } finally {
      await context.close();
    }
  },
  extensionWorker: async ({ context }, use) => {
    await use(context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker'));
  },
  dashboard: async ({ context, extensionWorker }, use) => {
    const browser = context.browser();
    if (!browser) throw new Error('The persistent Chromium browser is unavailable.');

    await context.pages()[0].goto(watchUrl);
    const id = new URL(extensionWorker.url()).hostname;
    await expect.poll(() => extensionWorker.evaluate(() => chrome.action.onClicked.hasListeners())).toBe(true);
    const cdp = await browser.newBrowserCDPSession();
    const { targetInfos: [tab] } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const [dashboard] = await Promise.all([
      context.waitForEvent('page'),
      cdp.send('Extensions.triggerAction', { id, targetId: tab.targetId }),
    ]);
    await cdp.detach();

    await expect(dashboard).toHaveURL(`chrome-extension://${id}/dashboard.html`);
    await use(dashboard);
  },
});

test('the toolbar action opens a local dashboard tab with explicit acquisition outcomes', async ({
  dashboard,
}) => {
  await expect(dashboard.getByRole('heading', { name: 'Tube Corpus' })).toBeVisible();
  const session = dashboard.getByLabel('Session status');
  const runCheck = dashboard.getByRole('button', { name: 'Run synthetic transcript check' });
  const status = dashboard.getByRole('status');

  await expect(session).toHaveValue('unverified');
  await runCheck.click();
  await expect(status).toHaveText(/^Unverified session\./);

  await session.selectOption('sign-in-required');
  await runCheck.click();
  await expect(status).toHaveText(/^Sign-in required\./);

  await session.selectOption('user-confirmed');
  await runCheck.click();
  await expect(status).toContainText('Synthetic transcript check passed.');
  await expect(status).toContainText('Video ID: EXAMPLE0001');
  await expect(status).toContainText('Caption language: fr');
  await expect(status).toContainText('1250 ms → 3200 ms: Une transcription de démonstration.');
  await expect(status).toContainText('3500 ms → unknown: Fin de la démonstration.');

  await session.selectOption('restricted');
  await expect(status).toBeEmpty();
  await runCheck.click();
  await expect(status).toHaveText(/^Restricted access\./);
  await expect(status).not.toContainText('Une transcription de démonstration.');
});

test('a panel with a cue missing its start rejects the entire transcript', async ({ context, extensionWorker }) => {
  const dashboard = await context.newPage();
  const id = new URL(extensionWorker.url()).hostname;
  await dashboard.goto(`chrome-extension://${id}/dashboard.html`);
  await dashboard.evaluate(() => {
    const template = document.querySelector<HTMLTemplateElement>('#synthetic-panel')!;
    template.content.querySelector('p')!.removeAttribute('data-start-ms');
  });
  await dashboard.getByLabel('Session status').selectOption('user-confirmed');
  await dashboard.getByRole('button', { name: 'Run synthetic transcript check' }).click();
  await expect(dashboard.getByRole('status')).toHaveText('Invalid or empty transcript.');
});

test('the content script reports the current video identity after in-page navigation', async ({
  context,
  extensionWorker,
}) => {
  const page = await context.newPage();
  await page.goto(watchUrl);
  await page.bringToFront();

  const requestIdentity = () => extensionWorker.evaluate(async () => {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id === undefined) throw new Error('The fixture tab is unavailable.');
    return chrome.tabs.sendMessage(activeTab.id, { type: 'watch-video-identity' }) as Promise<unknown>;
  });

  await expect(async () => {
    expect(await requestIdentity()).toEqual({ videoId: 'EXAMPLE0001' });
  }).toPass({ timeout: 5_000 });

  await page.evaluate(() => history.replaceState(null, '', '/watch?v=EXAMPLE0002'));
  expect(await requestIdentity()).toEqual({ videoId: 'EXAMPLE0002' });
});

test('the content script answers after in-app navigation from the home page to a video', async ({
  context,
  extensionWorker,
}) => {
  const page = await context.newPage();
  await page.goto(homeUrl);
  await page.bringToFront();

  const requestIdentity = () => extensionWorker.evaluate(async () => {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id === undefined) throw new Error('The fixture tab is unavailable.');
    return chrome.tabs.sendMessage(activeTab.id, { type: 'watch-video-identity' }) as Promise<unknown>;
  });

  await expect(async () => {
    expect(await requestIdentity()).toEqual({ videoId: null });
  }).toPass({ timeout: 5_000 });

  await page.evaluate(() => history.pushState(null, '', '/watch?v=EXAMPLE0001'));
  expect(await requestIdentity()).toEqual({ videoId: 'EXAMPLE0001' });
});

test('imports a local JSON track from the toolbar without Google authorization', async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Acquire one caption track' }).click();
  await dashboard.getByLabel('Video ID').fill('EXAMPLE0001');
  await dashboard.getByLabel('JSON cue file').setInputFiles(resolve('tests/fixtures/authorized-captions.json'));
  await dashboard.getByRole('button', { name: 'Import JSON' }).click();
  const result = dashboard.getByRole('status');
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({
    track: {
      videoId: 'EXAMPLE0001', trackKey: 'local.demo', language: 'fr', complete: true,
      cues: [
        { startMs: 3723456, endMs: 3723900, text: 'Alice : Café 42 !' },
        { startMs: 3723490, endMs: null, text: 'Encore.' },
      ],
    },
  });
});

test('downloads one track through the built page using only intercepted Google requests', async ({ dashboard }) => {
  await dashboard.addInitScript(() => {
    Object.defineProperty(chrome, 'identity', { configurable: true, value: {
      getAuthToken: async () => ({ token: 'synthetic-only' }),
    } });
  });
  const calls: string[] = [];
  await dashboard.route('https://youtube.googleapis.com/**', async route => {
    const url = new URL(route.request().url());
    calls.push(url.pathname);
    if (url.pathname === '/youtube/v3/captions') {
      await route.fulfill({ json: { kind: 'youtube#captionListResponse', items: [{
        kind: 'youtube#caption', id: 'synthetic-track', snippet: {
          videoId: 'EXAMPLE0001', language: 'fr', trackKind: 'standard', isDraft: false, status: 'serving',
        },
      }] } });
    } else {
      await route.fulfill({ contentType: 'application/octet-stream',
        body: 'WEBVTT\n\n01:02:03.456 --> 01:02:04.000\nAlice : Salut !\n' });
    }
  });
  await dashboard.getByRole('link', { name: 'Acquire one caption track' }).click();
  const videoId = dashboard.getByLabel('Video ID');
  await videoId.fill('EXAMPLE00012');
  const download = dashboard.getByRole('button', { name: 'Download one track' });
  await expect(download).toBeDisabled();
  await dashboard.getByRole('button', { name: 'Authorize with Google' }).click();
  await download.click();
  const result = dashboard.getByRole('status');
  await expect(result).toHaveText('Enter the 11-character video ID.');
  expect(calls).toEqual([]);
  await videoId.fill('EXAMPLE0001');
  await download.click();
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({
    evidence: 'serving_track_download', track: { source: 'captions_api', language: 'fr',
      cues: [{ startMs: 3723456, endMs: 3724000, text: 'Alice : Salut !' }] },
  });
  expect(calls).toEqual(['/youtube/v3/captions', '/youtube/v3/captions/synthetic-track']);
});
