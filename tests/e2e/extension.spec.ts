import { readdir, readFile } from 'node:fs/promises';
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
        '--host-resolver-rules=MAP * ~NOTFOUND',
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

test('reads synthetic transcript panels through the adapter without contacting YouTube', async ({ dashboard }) => {
  const requests: string[] = [];
  dashboard.context().on('request', request => {
    if (!request.url().startsWith('chrome-extension://')) requests.push(request.url());
  });
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await expect(dashboard.getByRole('heading', { name: 'Synthetic transcript panel' })).toBeVisible();
  await expect(dashboard.getByText('Live YouTube acquisition: disabled (live validation incomplete).')).toBeVisible();
  const scenario = dashboard.getByLabel('Scenario');
  const run = dashboard.getByRole('button', { name: 'Read synthetic panel' });
  const result = dashboard.getByRole('status');

  await scenario.selectOption({ label: 'Modern layout, English interface' });
  await run.click();
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({
    evidence: 'visible_panel_read',
    track: {
      videoId: 'EXAMPLE0001', trackKey: 'panel:modern-intro', language: 'en', captionType: 'automatic', complete: true,
      source: 'transcript_panel', qualityFlags: ['second_resolution'], cues: [
        { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 750000, endMs: null, text: 'The last cue is long before the end.' },
      ],
    },
  });
  await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');

  await scenario.selectOption({ label: 'Modern layout, French interface, long video' });
  await run.click();
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({
    track: { trackKey: 'panel:modern-long', language: 'fr', captionType: 'unknown', qualityFlags: ['second_resolution', 'unknown_caption_type'],
      cues: [
        { startMs: 3599000, text: 'Juste avant une heure.' }, { startMs: 3600000, text: 'Une heure pile.' },
        { startMs: 3723000, text: 'Même seconde, premier.' }, { startMs: 3723000, text: 'Même seconde, second.' },
      ] },
  });
  await expect(dashboard.locator('#interactions')).toHaveText('expand description, open transcript, close transcript');

  await scenario.selectOption({ label: 'Legacy layout, French interface' });
  await run.click();
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({ track: { trackKey: 'panel:legacy-intro', cues: [
    { startMs: 2000, text: 'Ancienne mise en page.' }, { startMs: 5000, text: 'Deuxième repère.' },
  ] } });
  await expect(dashboard.locator('#interactions')).toHaveText('open actions menu, open transcript, close transcript');

  await scenario.selectOption({ label: 'Outstanding continuation that loads' });
  await run.click();
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText())).toMatchObject({ track: { cues: [
    { startMs: 1000, text: 'First batch.' }, { startMs: 9000, text: 'Loaded on demand.' },
  ] } });
  await expect(dashboard.locator('#interactions')).toHaveText('expand description, open transcript, load more cues, close transcript');

  await scenario.selectOption({ label: 'Continuation that never loads' });
  await run.click();
  await dashboard.getByRole('button', { name: 'Cancel' }).click();
  await expect(result).toHaveText('{\n  "status": "cancelled"\n}');
  await expect(dashboard.locator('#interactions')).toHaveText('expand description, open transcript, load more cues, close transcript');

  for (const [label, status] of [
    ['Continuation that never loads', 'incomplete'],
    ['Active transcript search', 'incomplete'],
    ['No transcript offered', 'no_captions'],
    ['Sign-in prompt', 'auth_required'],
    ['In-app navigation during the read', 'identity_mismatch'],
  ]) {
    await scenario.selectOption({ label });
    await run.click();
    await expect(result).toContainText(`"status": "${status}"`, { timeout: 10_000 });
  }
  await expect(dashboard.locator('#interactions')).toHaveText('expand description, open transcript');
  expect(requests).toEqual([]);
});

for (const placement of ['external', 'foreign before opening', 'moved with absence', 'moved with restriction'] as const) {
  test(`checks the linked legacy menu's watch view in Chromium (${placement})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(placement => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'linked-menu-fixture';
        frame.dataset.noticeRead = 'false';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const menu = fixture.querySelector<HTMLElement>('ytd-menu-popup-renderer');
          if (!menu) return;
          observer.disconnect();
          const foreign = fixture.createElement('ytd-watch-flexy');
          foreign.setAttribute('video-id', 'EXAMPLE0002');
          foreign.style.visibility = 'hidden';
          fixture.body.append(foreign);
          const notice = fixture.createElement('ytd-message-renderer');
          const message = placement === 'moved with restriction'
            ? 'This is a members-only video.' : "La transcription n'est pas disponible.";
          const evidence = fixture.createTextNode(message);
          Object.defineProperty(evidence, 'data', { get: () => {
            frame.dataset.noticeRead = 'true';
            return message;
          } });
          notice.append(evidence);
          menu.querySelector('[aria-controls]')!.replaceWith(notice);
          const moveMenu = () => {
            menu.style.visibility = 'visible';
            foreign.append(menu);
          };
          if (placement === 'foreign before opening') moveMenu();
          else if (placement !== 'external') fixture.querySelector('ytd-menu-renderer button')!.addEventListener('click', moveMenu);
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, placement);
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Legacy layout, French interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect.soft(result).toHaveText(placement === 'external'
      ? '{ "status": "no_captions" }' : '{ "status": "ambiguous" }');
    await expect.soft(dashboard.locator('#linked-menu-fixture')).toHaveAttribute('data-notice-read', String(placement === 'external'));
    await expect(dashboard.locator('#interactions')).toHaveText(placement === 'foreign before opening' ? 'none' : 'open actions menu');
  });
}

for (const placement of [
  'external', 'inside the confirmed watch', 'foreign before opening', 'moved on opening', 'moved on cancellation', 'moved after closing',
] as const) {
  test(`checks the linked modern panel's watch view in Chromium (${placement})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(placement => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'linked-panel-fixture';
        frame.dataset.cueRead = 'false';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const foreign = fixture.createElement('ytd-watch-flexy');
        foreign.setAttribute('video-id', 'EXAMPLE0002');
        foreign.style.visibility = 'hidden';
        const movePanel = (panel: HTMLElement) => {
          panel.style.visibility = 'visible';
          foreign.append(panel);
        };
        new MutationObserver((_, observer) => {
          const panel = fixture.querySelector<HTMLElement>('ytd-engagement-panel-section-list-renderer');
          if (!panel) return;
          if (!foreign.isConnected) fixture.body.append(foreign);
          if (placement === 'inside the confirmed watch') {
            fixture.querySelector('ytd-watch-flexy[video-id="EXAMPLE0001"]')!.append(panel);
            observer.disconnect();
            return;
          }
          if (placement === 'foreign before opening') {
            movePanel(panel);
            observer.disconnect();
            return;
          }
          const cue = panel.querySelector('.segment-text');
          if (!cue) return;
          observer.disconnect();
          if (placement === 'moved after closing') {
            panel.querySelector('[aria-label="Close transcript"]')!.addEventListener('click', () => {
              queueMicrotask(() => movePanel(panel));
            });
            return;
          }
          const text = placement === 'external' ? cue.textContent! : 'Cue from the foreign watch view.';
          const evidence = fixture.createTextNode(text);
          Object.defineProperty(evidence, 'data', { get: () => {
            frame.dataset.cueRead = 'true';
            return text;
          } });
          cue.replaceChildren(evidence);
          if (placement !== 'external') movePanel(panel);
          if (placement === 'moved on cancellation') document.querySelector<HTMLButtonElement>('#cancel')!.click();
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, placement);
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    const frame = dashboard.locator('#linked-panel-fixture');
    const interactions = dashboard.locator('#interactions');
    if (placement === 'external' || placement === 'inside the confirmed watch') {
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track).toMatchObject({ videoId: 'EXAMPLE0001', cues: [
        { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 750000, endMs: null, text: 'The last cue is long before the end.' },
      ] });
      if (placement === 'external') await expect(frame).toHaveAttribute('data-cue-read', 'true');
      await expect(interactions).toHaveText('pause, expand description, open transcript, close transcript');
    } else if (placement === 'moved after closing') {
      await expect(result).toHaveText('{ "status": "ambiguous" }');
      await expect(interactions).toHaveText('pause, expand description, open transcript, close transcript');
      await expect(dashboard.frameLocator('#linked-panel-fixture')
        .locator('ytd-watch-flexy[video-id="EXAMPLE0002"] #synthetic-transcript-panel[hidden]')).toHaveCount(1);
    } else {
      await expect.soft(result).toHaveText(placement === 'moved on cancellation'
        ? '{ "status": "cancelled" }' : '{ "status": "ambiguous" }');
      await expect.soft(frame).toHaveAttribute('data-cue-read', 'false');
      if (placement === 'foreign before opening') {
        await expect(interactions).toHaveText('pause, expand description');
      } else {
        await expect(interactions).toHaveText('pause, expand description, open transcript');
        await expect(dashboard.frameLocator('#linked-panel-fixture')
          .locator('ytd-watch-flexy[video-id="EXAMPLE0002"] [data-synthetic-video-id="EXAMPLE0001"]:not([hidden])')).toHaveCount(1);
      }
    }
  });
}

for (const release of [true, false]) {
  test(`waits for a rendered Chromium transcript opener under inert (released: ${release})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(() => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'inert-opener-fixture';
        frame.height = '400';
        frame.dataset.clickedWhileInert = 'false';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const section = fixture.querySelector<HTMLElement>('ytd-video-description-transcript-section-renderer');
          if (!section) return;
          observer.disconnect();
          section.inert = true;
          section.addEventListener('click', () => {
            if (section.inert) frame.dataset.clickedWhileInert = 'true';
          });
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const frame = dashboard.locator('#inert-opener-fixture');
    const section = dashboard.frameLocator('#inert-opener-fixture').locator('ytd-video-description-transcript-section-renderer');
    const opener = section.locator('button');
    await expect(opener).toBeVisible();
    expect(await opener.evaluate(button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      const hit = button.ownerDocument.elementFromPoint(x + width / 2, y + height / 2);
      return hit !== null && !button.contains(hit);
    })).toBe(true);
    await expect(frame).toHaveAttribute('data-clicked-while-inert', 'false');
    if (release) await section.evaluate((element: HTMLElement) => { element.inert = false; });
    const result = dashboard.getByRole('status');
    await expect(result).toContainText(release ? '"status": "success"' : '"status": "timeout"', { timeout: 7_000 });
    await expect(frame).toHaveAttribute('data-clicked-while-inert', 'false');
    await expect(dashboard.locator('#interactions')).toHaveText(release
      ? 'pause, expand description, open transcript, close transcript' : 'pause, expand description');
  });
}

for (const [notice, layout] of [
  ['Transcript is not available for this video.', 'standalone'],
  ["La transcription n'est pas disponible pour cette vidéo.", 'expanded description'],
] as const) {
  test(`recognizes a modern absence notice in Chromium (${layout})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(({ notice, layout }) => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const expander = fixture.querySelector('ytd-text-inline-expander');
          if (!expander) return;
          observer.disconnect();
          const section = fixture.createElement('ytd-video-description-transcript-section-renderer');
          const message = fixture.createElement('ytd-message-renderer');
          message.textContent = notice;
          if (layout === 'standalone') {
            section.append(message);
            expander.replaceWith(section);
          } else {
            expander.setAttribute('is-expanded', '');
            expander.replaceChildren(message, section);
          }
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, { notice, layout });
    await dashboard.getByLabel('Scenario').selectOption({ label: 'No transcript offered' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    await expect(dashboard.getByRole('status')).toContainText('"status": "no_captions"', { timeout: 10_000 });
    await expect(dashboard.locator('#interactions')).toHaveText('none');
  });
}

test('reads the modern transcript after a CSS-hidden section in Chromium', async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await dashboard.evaluate(() => {
    const implementation = document.implementation;
    const createDocument = implementation.createHTMLDocument;
    implementation.createHTMLDocument = () => {
      implementation.createHTMLDocument = createDocument;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const fixture = frame.contentDocument!;
      new MutationObserver((_, observer) => {
        const expander = fixture.querySelector('ytd-text-inline-expander');
        if (!expander) return;
        observer.disconnect();
        const hidden = fixture.createElement('ytd-video-description-transcript-section-renderer');
        hidden.style.display = 'none';
        expander.before(hidden);
      }).observe(fixture, { childList: true, subtree: true });
      return fixture;
    };
  });
  await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
  await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
  const result = dashboard.getByRole('status');
  await expect(result).toContainText('"status": "success"', { timeout: 7_000 });
  expect(JSON.parse(await result.innerText()).track).toMatchObject({
    videoId: 'EXAMPLE0001', cues: expect.arrayContaining([
      { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' },
    ]),
  });
  await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
});

for (const [video, foreignMetadata, expected] of [
  ['ordinary', '<meta itemprop="isLiveBroadcast" content="True">', 'success'],
  ['ongoing', '<meta itemprop="endDate" content="2026-01-01">', 'unavailable'],
  ['archive', '', 'success'],
] as const) {
  test(`reads live metadata only from the synthetic watch document head (${video}, foreign metadata: ${!!foreignMetadata})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(({ video, foreignMetadata }) => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        if (video !== 'ordinary') fixture.head.insertAdjacentHTML('beforeend', '<meta itemprop="isLiveBroadcast" content="True">');
        if (video === 'archive') fixture.head.insertAdjacentHTML('beforeend', '<meta itemprop="endDate" content="2026-01-01">');
        if (foreignMetadata) {
          fixture.body.insertAdjacentHTML('beforeend', `<ytd-watch-flexy video-id="EXAMPLE0002" hidden>${foreignMetadata}</ytd-watch-flexy>`);
        }
        return fixture;
      };
    }, { video, foreignMetadata });
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText(`"status": "${expected}"`);
    if (expected === 'success') {
      expect(JSON.parse(await result.innerText()).track).toMatchObject({ videoId: 'EXAMPLE0001', cues: expect.arrayContaining([
        { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' },
      ]) });
    } else await expect(dashboard.locator('#interactions')).toHaveText('none');
  });
}

for (const scenario of [
  'none', 'hidden submenu row', 'hidden submenu label', 'hidden track row', 'foreign submenu label', 'foreign track label',
  'disabled playback', 'inert settings', 'settings become inert', 'disabled submenu',
] as const) {
  test(`uses only owned rendered player menu evidence in Chromium (${scenario})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(scenario => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'player-fixture';
        frame.dataset.settingsClicks = '0';
        frame.dataset.submenuClicks = '0';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const style = fixture.createElement('style');
        style.textContent = '.hidden-control { visibility: hidden; }';
        fixture.head.append(style);
        new MutationObserver((_, observer) => {
          if (scenario === 'disabled playback') fixture.querySelector('.ytp-play-button:not([aria-disabled])')?.setAttribute('aria-disabled', 'true');
          const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
          if (!list) return;
          observer.disconnect();
          list.removeAttribute('lang');
          fixture.querySelector('ytd-transcript-footer-renderer')!.remove();
          list.querySelector('.segment-text')!.textContent = (
            'Quand vous êtes dans une forêt, les arbres sont tout autour de vous et nous pouvons aussi les observer. '
          ).repeat(24);

          const player = fixture.querySelector('.html5-video-player')!;
          const settings = fixture.createElement('button');
          settings.className = 'ytp-settings-button';
          settings.textContent = 'Settings';
          settings.setAttribute('aria-expanded', 'false');
          const menu = fixture.createElement('div');
          menu.className = 'ytp-settings-menu';
          const row = (name: string, role: string) => {
            const item = fixture.createElement('div');
            item.className = 'ytp-menuitem';
            item.setAttribute('role', role);
            const label = fixture.createElement('span');
            label.className = 'ytp-menuitem-label';
            label.textContent = name;
            item.append(label);
            return item;
          };
          const addForeignLabel = (item: Element, text: string) => {
            const panel = fixture.createElement('ytd-engagement-panel-section-list-renderer');
            const label = fixture.createElement('span');
            label.className = 'ytp-menuitem-label';
            label.textContent = text;
            panel.append(label);
            item.prepend(panel);
          };
          const submenu = row(scenario === 'foreign submenu label' ? 'Quality' : 'Subtitles/CC (1)', 'menuitem');
          if (scenario === 'foreign submenu label') addForeignLabel(submenu, 'Subtitles/CC (1)');
          const wrapper = fixture.createElement('div');
          wrapper.classList.toggle('hidden-control', scenario === 'hidden submenu row');
          submenu.setAttribute('aria-disabled', String(scenario === 'disabled submenu'));
          submenu.firstElementChild!.classList.toggle('hidden-control', scenario === 'hidden submenu label');
          wrapper.append(submenu);
          submenu.onclick = () => {
            frame.dataset.submenuClicks = String(Number(frame.dataset.submenuClicks) + 1);
            if (scenario === 'settings become inert') settings.parentElement!.inert = true;
            const track = row(scenario === 'foreign track label' ? 'French' : 'French (auto-generated)', 'menuitemradio');
            if (scenario === 'foreign track label') addForeignLabel(track, 'French (auto-generated)');
            track.classList.toggle('hidden-control', scenario === 'hidden track row');
            menu.replaceChildren(row('Off', 'menuitemradio'), track);
          };
          settings.onclick = () => {
            frame.dataset.settingsClicks = String(Number(frame.dataset.settingsClicks) + 1);
            const opening = settings.getAttribute('aria-expanded') === 'false';
            settings.setAttribute('aria-expanded', String(opening));
            menu.replaceChildren(...(opening ? [wrapper] : []));
            if (opening) frame.dataset.submenuRects = String(submenu.getClientRects().length);
          };
          const settingsGroup = fixture.createElement('div');
          settingsGroup.inert = scenario === 'inert settings';
          settingsGroup.append(settings);
          player.append(settingsGroup, menu);
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, scenario);
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText('"status": "success"');
    const frame = dashboard.locator('#player-fixture');
    await expect.soft(frame).toHaveAttribute('data-settings-clicks', scenario === 'inert settings' ? '0' : scenario === 'settings become inert' ? '1' : '2');
    if (scenario !== 'inert settings') await expect(frame).toHaveAttribute('data-submenu-rects', '1');
    await expect.soft(frame).toHaveAttribute('data-submenu-clicks',
      ['none', 'hidden track row', 'foreign track label', 'disabled playback', 'settings become inert'].includes(scenario) ? '1' : '0');
    const hint = ['none', 'disabled playback', 'settings become inert'].includes(scenario) ? 'track_hint_fr_automatic'
      : scenario === 'foreign track label' ? 'track_hint_fr_manual' : null;
    const track = JSON.parse(await result.innerText()).track;
    expect(track).toMatchObject({ videoId: 'EXAMPLE0001', cues: expect.arrayContaining([
      { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
      { startMs: 750000, endMs: null, text: 'The last cue is long before the end.' },
    ]) });
    expect(track.qualityFlags).toEqual([
      'second_resolution', ...(hint ? [hint] : []),
      'unknown_caption_type', 'unknown_language',
    ]);
    await expect(dashboard.frameLocator('#player-fixture').locator('.ytp-settings-button')).toHaveAttribute('aria-expanded', String(scenario === 'settings become inert'));
    await expect(dashboard.locator('#interactions')).toHaveText(scenario === 'disabled playback'
      ? 'expand description, open transcript, close transcript' : 'pause, expand description, open transcript, close transcript');
  });
}

for (const { connected, property } of [
  { connected: false, property: 'display' },
  { connected: false, property: 'visibility' },
  { connected: false, property: 'content-visibility' },
  { connected: false, property: 'opacity' },
  { connected: true, property: 'display' },
  { connected: true, property: 'visibility' },
  { connected: true, property: 'content-visibility' },
  { connected: true, property: 'opacity' },
] as const) {
  test(`honors ${property} in cue text and timestamps in a ${connected ? 'connected' : 'detached'} document`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(({ connected, property }) => {
      const hidden = { display: 'none', visibility: 'hidden', 'content-visibility': 'hidden', opacity: '0.00' }[property];
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument.bind(implementation);
      implementation.createHTMLDocument = title => {
        implementation.createHTMLDocument = createDocument;
        let fixture: Document;
        if (connected) {
          const frame = document.createElement('iframe');
          document.body.append(frame);
          fixture = frame.contentDocument!;
          const style = fixture.createElement('style');
          style.textContent = `.hidden-fixture-text { ${property}: ${hidden}; }
            .visible-fixture-text { visibility: visible; }`;
          fixture.head.append(style);
        } else {
          fixture = createDocument(title);
        }
        new MutationObserver((_, observer) => {
          const text = fixture.querySelector('.segment-text');
          const timestamp = fixture.querySelector('.segment-timestamp');
          if (!text || !timestamp) return;
          observer.disconnect();
          const fragment = fixture.createElement('span');
          if (connected) fragment.className = 'hidden-fixture-text';
          else fragment.style.setProperty(property, hidden);
          if (property === 'content-visibility') fragment.style.display = 'inline-block';
          fragment.innerHTML = '<b>42</b>';
          text.prepend(fragment);
          timestamp.append(fragment.cloneNode(true));
          if (property === 'opacity') {
            fragment.firstElementChild!.setAttribute('style', 'opacity: 1');
            timestamp.lastElementChild!.firstElementChild!.setAttribute('style', 'opacity: 1');
            const faint = fixture.createElement('span');
            faint.style.opacity = '0.01';
            faint.textContent = 'Kept. ';
            text.prepend(faint);
            const wrapper = fragment.cloneNode(false) as HTMLElement;
            wrapper.innerHTML = '<span class="segment-timestamp" style="opacity: 1">0:42</span>';
            timestamp.before(wrapper);
          }
          if (property === 'visibility') {
            const hiddenTimestamp = timestamp.cloneNode(false) as HTMLElement;
            hiddenTimestamp.textContent = '0:42';
            const wrapper = fragment.cloneNode(false) as HTMLElement;
            timestamp.before(wrapper);
            wrapper.append(hiddenTimestamp);
            const shown = fixture.createElement('b');
            if (connected) shown.className = 'visible-fixture-text';
            else shown.style.visibility = 'visible';
            shown.textContent = 'Visible. ';
            fragment.append(shown);
          }
          if (property === 'content-visibility') {
            const wrapper = fragment.cloneNode(false) as HTMLElement;
            const skippedTimestamp = timestamp.cloneNode(false) as HTMLElement;
            skippedTimestamp.style.visibility = 'visible';
            skippedTimestamp.textContent = '0:42';
            wrapper.append(skippedTimestamp);
            timestamp.before(wrapper);
            const skippedRoot = fragment.cloneNode(false) as HTMLElement;
            skippedRoot.classList.add('segment-text');
            skippedRoot.textContent = 'Skipped root. ';
            text.before(skippedRoot);
            const auto = fixture.createElement('span');
            auto.style.display = 'inline-block';
            auto.style.contentVisibility = 'auto';
            auto.textContent = 'Kept. ';
            text.prepend(auto);
          }
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, { connected, property });
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText('"status": "success"');
    expect(JSON.parse(await result.innerText()).track.cues[0])
      .toEqual({ startMs: 1000, endMs: null,
        text: `${{ display: '', visibility: 'Visible. ', 'content-visibility': 'Kept. ', opacity: 'Kept. ' }[property]}Welcome to the synthetic transcript.` });
  });
}

for (const connected of [false, true]) {
  for (const kind of ['disclosure', 'stylesheet', 'dialog and popover', 'SVG descriptions', 'SVG notice'] as const) {
    test(`reads exact cues with native ${kind} exclusions in a ${connected ? 'connected' : 'detached'} Chromium document`, async ({ dashboard }) => {
      await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
      await dashboard.evaluate(({ connected, kind }) => {
        const implementation = document.implementation;
        const createDocument = implementation.createHTMLDocument;
        implementation.createHTMLDocument = title => {
          implementation.createHTMLDocument = createDocument;
          let fixture = createDocument.call(implementation, title);
          if (connected) {
            const frame = document.createElement('iframe');
            document.body.append(frame);
            fixture = frame.contentDocument!;
            const style = fixture.createElement('style');
            style.textContent = 'details.revealed::details-content { content-visibility: visible; }';
            fixture.head.append(style);
          }
          new MutationObserver((_, observer) => {
            if (kind === 'SVG notice') {
              const watch = fixture.querySelector('ytd-watch-flexy');
              if (!watch) return;
              observer.disconnect();
              watch.insertAdjacentHTML('beforeend', '<ytd-message-renderer>'
                + '<svg width="16" height="16"><title>Sign in</title><desc>Icon description</desc>'
                + '<circle cx="8" cy="8" r="4" /></svg></ytd-message-renderer>');
              return;
            }
            const [text, secondText] = fixture.querySelectorAll('.segment-text');
            const [timestamp, secondTimestamp] = fixture.querySelectorAll('.segment-timestamp');
            if (!secondText || !secondTimestamp) return;
            observer.disconnect();
            if (kind === 'SVG descriptions') {
              text.innerHTML = 'First <svg width="16" height="16"><title>Icon title</title><desc>Icon description</desc>'
                + '<circle cx="8" cy="8" r="4" /></svg>last.';
              secondText.innerHTML = '<svg width="90" height="20"><text x="0" y="15">Visible <tspan>SVG</tspan></text></svg> '
                + '<desc>and HTML text.</desc>';
              return;
            }
            if (kind === 'stylesheet') {
              text.insertAdjacentHTML('beforeend', '<style>.fixture { color: red; }</style>');
              timestamp.insertAdjacentHTML('beforeend', '<style>.fixture { color: red; }</style>');
              return;
            }
            if (kind === 'dialog and popover') {
              text.innerHTML = 'Before<dialog>Closed dialog</dialog><span popover>Closed popover</span>'
                + '<dialog open>Open dialog</dialog>After';
              return;
            }
            text.innerHTML = 'Before<details>Hidden raw text<div><summary>Nested summary</summary></div>'
              + '<summary><span>Mo</span><em>re</em></summary><summary>Second summary</summary>'
              + '<div style="visibility: visible">Not displayed</div></details><span>After</span>'
              + '<details open><summary>Open</summary><div>Displayed</div></details>'
              + (connected ? '<details class="revealed"><summary>CSS</summary><div>Override</div></details>' : '');
            secondTimestamp.innerHTML = '<details><summary><span>0:</span><em>04</em></summary>42</details>';
            secondTimestamp.insertAdjacentHTML('beforebegin',
              '<details><summary></summary><span class="segment-timestamp">0:42</span></details>');
            secondText.insertAdjacentHTML('beforebegin',
              '<details><summary></summary><span class="segment-text">Hidden text root</span></details>');
          }).observe(fixture, { childList: true, subtree: true });
          return fixture;
        };
      }, { connected, kind });
      await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
      const result = dashboard.getByRole('status');
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track.cues.slice(0, 2)).toEqual([
        { startMs: 1000, endMs: null, text: {
          disclosure: `Before More After Open Displayed${connected ? ' CSS Override' : ''}`,
          stylesheet: 'Welcome to the synthetic transcript.',
          'dialog and popover': 'Before Open dialog After',
          'SVG descriptions': 'First last.',
          'SVG notice': 'Welcome to the synthetic transcript.',
        }[kind] },
        { startMs: 4000, endMs: null, text: kind === 'SVG descriptions' ? 'Visible SVG and HTML text.' : 'Bonjour, café & thé !' },
      ]);
    });
  }
}

for (const barrier of ['none', 'playback', 'transcript'] as const) {
  test(`ignores the comments sign-in prompt in Chromium (access barrier: ${barrier})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(barrier => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const watch = fixture.querySelector('ytd-watch-flexy');
          if (!watch) return;
          observer.disconnect();
          watch.insertAdjacentHTML('beforeend',
            '<ytd-comments><ytd-message-renderer>Sign in to comment</ytd-message-renderer></ytd-comments>');
          if (barrier === 'playback') {
            watch.querySelector('.html5-video-player')!.insertAdjacentHTML('beforeend',
              '<yt-playability-error-supported-renderers>Sign in to watch this video</yt-playability-error-supported-renderers>');
          }
          if (barrier === 'transcript') {
            watch.querySelector('ytd-text-inline-expander')!.insertAdjacentHTML('beforeend',
              '<ytd-message-renderer>Sign in to view the transcript</ytd-message-renderer>');
          }
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, barrier);
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    if (barrier === 'none') {
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track).toMatchObject({
        videoId: 'EXAMPLE0001',
        cues: expect.arrayContaining([{ startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' }]),
      });
      await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
    } else {
      await expect(result).toHaveText('{\n  "status": "auth_required"\n}');
      await expect(dashboard.locator('#interactions')).toHaveText('none');
    }
  });
}

for (const skipped of ['CSS', 'opacity', 'closed details'] as const) {
  test(`ignores transcript control labels and barriers inside ${skipped}`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(skipped => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const style = fixture.createElement('style');
        style.textContent = skipped === 'opacity' ? '.skip-contents { opacity: 0; }'
          : '.skip-contents { display: inline-block; content-visibility: hidden; }';
        fixture.head.append(style);
        new MutationObserver((_, observer) => {
          const section = fixture.querySelector('ytd-video-description-transcript-section-renderer');
          if (!section) return;
          observer.disconnect();
          section.insertAdjacentHTML('afterbegin', skipped !== 'closed details' ? `
            <button aria-controls="unrelated-panel"><span class="skip-contents">Show transcript</span></button>
            <button aria-controls="unrelated-panel" class="skip-contents" aria-label="Show transcript">Show transcript</button>
            <div class="skip-contents">
              <button aria-controls="unrelated-panel" aria-label="Show transcript">Show transcript</button>
            </div>
          ` : `
            <button aria-controls="unrelated-panel"><details><summary>Other action</summary>Show transcript</details></button>
            <details><summary>Other action</summary>
              <button aria-controls="unrelated-panel" aria-label="Show transcript">Show transcript</button>
            </details>
          `);
          fixture.body.insertAdjacentHTML('beforeend', `
            <ytd-engagement-panel-section-list-renderer id="unrelated-panel"
              visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"></ytd-engagement-panel-section-list-renderer>
          `);
          const expander = fixture.querySelector('ytd-text-inline-expander')!;
          expander.insertAdjacentHTML('beforeend',
            skipped !== 'closed details' ? '<ytd-message-renderer class="skip-contents"><span>Unusual traffic</span></ytd-message-renderer>'
              : '<details><summary>Other notice</summary><ytd-message-renderer>Unusual traffic</ytd-message-renderer></details>');
          if (skipped === 'closed details') {
            const disclosure = fixture.createElement('details');
            disclosure.innerHTML = '<summary>More</summary>';
            section.before(disclosure);
            disclosure.append(section);
            const opener = fixture.createElement('button');
            opener.setAttribute('aria-controls', 'unrelated-panel');
            opener.setAttribute('aria-label', 'Show transcript');
            section.prepend(opener);
            expander.querySelector('#expand')!.addEventListener('click', () => {
              opener.remove();
              disclosure.open = true;
            }, { once: true });
          }
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, skipped);
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText('"status": "success"');
    expect(JSON.parse(await result.innerText()).track.cues[0])
      .toEqual({ startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' });
    await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
  });
}

for (const visibleDescendant of [false, true]) {
  test(`checks translation evidence in a CSS-hidden footer in Chromium (visible descendant: ${visibleDescendant})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(visibleDescendant => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const style = fixture.createElement('style');
        style.textContent = '.hidden-footer { visibility: hidden; } .visible-track { visibility: visible; }';
        fixture.head.append(style);
        new MutationObserver((_, observer) => {
          const footer = fixture.querySelector('ytd-transcript-footer-renderer');
          if (!footer) return;
          observer.disconnect();
          footer.classList.add('hidden-footer');
          footer.setAttribute('aria-label', 'French (auto-translated)');
          const label = fixture.createElement('span');
          if (visibleDescendant) label.classList.add('visible-track');
          label.textContent = 'English (auto-translated)';
          footer.replaceChildren(label);
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, visibleDescendant);
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    if (visibleDescendant) await expect(result).toHaveText('{ "status": "ambiguous" }');
    else {
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track).toMatchObject({ language: 'en', captionType: 'unknown', translated: false });
    }
  });
}

test('a continuation during the CC menu wait needs new cues after the list returns', async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await dashboard.evaluate(() => {
    const implementation = document.implementation;
    const createDocument = implementation.createHTMLDocument;
    implementation.createHTMLDocument = () => {
      implementation.createHTMLDocument = createDocument;
      const frame = document.createElement('iframe');
      frame.id = 'continuation-fixture';
      document.body.append(frame);
      const fixture = frame.contentDocument!;
      new MutationObserver((_, observer) => {
        const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
        if (!list?.querySelector('.segment-text')) return;
        observer.disconnect();
        list.removeAttribute('lang');
        fixture.querySelector('ytd-transcript-footer-renderer')!.remove();
        const player = fixture.querySelector('.html5-video-player')!;
        const settings = fixture.createElement('button');
        settings.className = 'ytp-settings-button';
        settings.textContent = 'Settings';
        settings.setAttribute('aria-expanded', 'false');
        const menu = fixture.createElement('div');
        menu.className = 'ytp-settings-menu';
        player.append(settings, menu);
        settings.onclick = () => {
          const opening = settings.getAttribute('aria-expanded') === 'false';
          settings.setAttribute('aria-expanded', String(opening));
          menu.innerHTML = opening
            ? '<button class="ytp-menuitem"><span class="ytp-menuitem-label">Subtitles/CC</span></button>' : '';
          menu.querySelector('button')?.addEventListener('click', () => {
            const loading = fixture.createElement('div');
            loading.setAttribute('role', 'progressbar');
            loading.textContent = 'Loading cues…';
            const marker = fixture.createElement('ytd-continuation-item-renderer');
            marker.textContent = 'More cues';
            list.replaceWith(loading, marker);
            queueMicrotask(() => {
              loading.replaceWith(list);
              marker.remove();
              menu.innerHTML = '<button class="ytp-menuitem" role="menuitemradio" aria-checked="true">'
                + '<span class="ytp-menuitem-label">Off</span></button>'
                + '<button class="ytp-menuitem" role="menuitemradio" aria-checked="false">'
                + '<span class="ytp-menuitem-label">English</span></button>';
              frame.dataset.restoredRows = String(list.querySelectorAll('.segment-text').length);
            });
          });
        };
      }).observe(fixture, { childList: true, subtree: true });
      return fixture;
    };
  });
  await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
  await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
  await expect(dashboard.locator('#continuation-fixture')).toHaveAttribute('data-restored-rows', '4');
  await expect(dashboard.getByRole('status')).toHaveText('{ "status": "incomplete" }');
});

for (const evidence of ['visible descendant', 'hidden descendant', 'foreign descendant'] as const) {
  test(`checks a continuation in a hidden sibling list in Chromium (${evidence})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(evidence => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'hidden-continuation-fixture';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const marker = fixture.querySelector('ytd-continuation-item-renderer');
          if (!marker) return;
          observer.disconnect();
          const list = fixture.createElement('ytd-transcript-segment-list-renderer');
          list.style.visibility = 'hidden';
          marker.parentElement!.after(list);
          list.append(marker);
          const label = fixture.createElement('span');
          label.textContent = 'More cues';
          if (evidence !== 'hidden descendant') label.style.visibility = 'visible';
          if (evidence === 'foreign descendant') {
            const foreign = fixture.createElement('ytd-engagement-panel-section-list-renderer');
            foreign.append(label);
            marker.append(foreign);
          } else {
            marker.append(label);
          }
          const view = fixture.defaultView!;
          frame.dataset.markerVisibility = view.getComputedStyle(marker).visibility;
          frame.dataset.renderedLabel = String(view.getComputedStyle(label).visibility === 'visible'
            && label.getBoundingClientRect().width > 0);
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, evidence);
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Continuation that never loads' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    const frame = dashboard.locator('#hidden-continuation-fixture');
    await expect(frame).toHaveAttribute('data-marker-visibility', 'hidden');
    await expect(frame).toHaveAttribute('data-rendered-label', String(evidence !== 'hidden descendant'));
    if (evidence === 'visible descendant') {
      await expect(result).toHaveText('Reading the synthetic panel…');
      await expect(result).toHaveText('{ "status": "incomplete" }', { timeout: 7_000 });
    } else {
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track.cues).toEqual([
        { startMs: 1000, endMs: null, text: 'Only the first batch.' },
      ]);
    }
    await expect(dashboard.locator('#interactions')).toHaveText('expand description, open transcript, close transcript');
  });
}

for (const [content, scope] of [
  ['text', 'panel'], ['text', 'hidden subtree'], ['text', 'continuation'],
  ['graphic', 'panel'], ['graphic', 'hidden visibility'], ['graphic', 'continuation'], ['graphic', 'cleared'],
  ['stroke', 'panel'], ['stroke', 'hidden visibility'], ['stroke', 'continuation'], ['stroke', 'cleared'],
] as const) {
  test(`checks a Chromium loading indicator with ${content} (${scope})`, async ({ dashboard }) => {
    const withContinuation = content === 'text' || scope === 'continuation';
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(({ content, scope, withContinuation }) => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'loading-fixture';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const style = fixture.createElement('style');
        style.textContent = '.loading { visibility: hidden; } .shown { visibility: visible; }'
          + '.graphic { display: inline-block; width: 16px; height: 16px; background: black; }';
        fixture.head.append(style);
        new MutationObserver((_, observer) => {
          const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
          const continuation = list?.querySelector('ytd-continuation-item-renderer');
          if (!list?.firstElementChild || (withContinuation && !continuation)) return;
          observer.disconnect();
          const loading = fixture.createElement('div');
          loading.setAttribute('role', 'progressbar');
          loading.className = 'loading';
          const shown = scope === 'hidden visibility' ? '' : 'shown';
          const stroke = (className: string, attributes = 'stroke="black"') =>
            `<svg width="32" height="16"><line class="${className}" x1="4" x2="28" y1="8" y2="8" ${attributes}/></svg>`;
          if (content === 'text') loading.innerHTML = '<span class="shown">Loading more cues…</span>';
          else if (content === 'graphic') loading.innerHTML = `<span><span class="graphic ${shown}"></span></span>`;
          else loading.innerHTML = stroke(`stroke ${shown}`);
          if (scope === 'hidden visibility') {
            loading.insertAdjacentHTML('beforeend', '<span style="opacity: 0"><span class="graphic shown"></span></span>'
              + '<span style="display: inline-block; content-visibility: hidden"><span class="graphic shown"></span></span>'
              + '<details><summary></summary><span class="graphic shown"></span></details>');
            if (content === 'stroke') {
              loading.insertAdjacentHTML('beforeend', stroke('shown', 'stroke="transparent"')
                + stroke('shown', 'stroke="black" stroke-opacity="0"') + stroke('shown', '')
                + `<span style="opacity: 0">${stroke('shown')}</span>`
                + `<span style="display: inline-block; content-visibility: hidden">${stroke('shown')}</span>`
                + `<details><summary></summary>${stroke('shown')}</details>`);
            }
          }
          if (scope === 'hidden subtree') loading.hidden = true;
          (scope === 'continuation' ? continuation! : list).append(loading);
          const box = loading.querySelector('.graphic, .stroke')?.getBoundingClientRect();
          if (box) frame.dataset.graphicSize = `${box.width}x${box.height}`;
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, { content, scope, withContinuation });
    await dashboard.getByLabel('Scenario').selectOption({
      label: withContinuation ? 'Outstanding continuation that loads' : 'Modern layout, English interface',
    });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    const frame = dashboard.locator('#loading-fixture');
    if (content === 'graphic') await expect(frame).toHaveAttribute('data-graphic-size', '16x16');
    if (content === 'stroke') await expect(frame).toHaveAttribute('data-graphic-size', '24x0');
    if (scope === 'cleared') {
      await expect(result).toHaveText('Reading the synthetic panel…');
      await frame.evaluate((element: HTMLIFrameElement) => {
        const fixture = element.contentDocument!;
        const loading = fixture.querySelector('[role="progressbar"]')!;
        const list = loading.parentElement!;
        const cue = list.querySelector('ytd-transcript-segment-renderer')!.cloneNode(true) as Element;
        cue.querySelector('.segment-timestamp')!.textContent = '13:00';
        cue.querySelector('.segment-text')!.textContent = 'Loaded after the indicator cleared.';
        loading.replaceWith(cue);
      });
    }
    if (scope === 'panel') {
      await expect(result).toHaveText('{ "status": "incomplete" }', { timeout: 10_000 });
      await expect(dashboard.locator('#interactions')).not.toContainText('load more cues');
    } else {
      await expect(result).toContainText('"status": "success"');
      const { track } = JSON.parse(await result.innerText());
      const nominal = ['Welcome to the synthetic transcript.', 'Bonjour, café & thé !', 'Bonjour, café & thé !',
        'The last cue is long before the end.'];
      const expected = withContinuation ? ['First batch.', 'Loaded on demand.'] : nominal;
      if (scope === 'cleared') expected.push('Loaded after the indicator cleared.');
      expect(track.cues.map((cue: { text: string }) => cue.text)).toEqual(expected);
    }
  });
}

test('waits for a NEL-only Chromium cue to acquire text', async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await dashboard.evaluate(() => {
    const implementation = document.implementation;
    const createDocument = implementation.createHTMLDocument;
    implementation.createHTMLDocument = () => {
      implementation.createHTMLDocument = createDocument;
      const frame = document.createElement('iframe');
      frame.id = 'nel-cue-fixture';
      document.body.append(frame);
      const fixture = frame.contentDocument!;
      new MutationObserver((_, observer) => {
        const cue = fixture.querySelector('.segment-text');
        if (!cue) return;
        observer.disconnect();
        cue.textContent = '\u0085';
        document.addEventListener('populate-nel-cue', () => {
          cue.textContent = '\u0085Cafe\u0301\u0085   ready.\u0085';
        }, { once: true });
        frame.dataset.pending = 'true';
      }).observe(fixture, { childList: true, subtree: true });
      return fixture;
    };
  });
  await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
  await expect(dashboard.locator('#nel-cue-fixture')).toHaveAttribute('data-pending', 'true');
  const result = dashboard.getByRole('status');
  await expect(result).toHaveText('Reading the synthetic panel…', { timeout: 1_000 });
  await dashboard.evaluate(() => document.dispatchEvent(new Event('populate-nel-cue')));
  await expect(result).toContainText('"status": "success"');
  expect(JSON.parse(await result.innerText()).track.cues[0])
    .toEqual({ startMs: 1000, endMs: null, text: 'Café ready.' });
  await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
});

for (const settled of ['restored', 'still hidden', 'removed', 'changed', 'active search'] as const) {
  test(`tracks a cue temporarily hidden during Chromium loading (${settled})`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(() => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'pending-cue-fixture';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        new MutationObserver((_, observer) => {
          const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
          if (!list) return;
          observer.disconnect();
          list.querySelectorAll('ytd-transcript-segment-renderer')[1].setAttribute('id', 'pending-cue');
          list.insertAdjacentHTML('beforeend', '<div role="progressbar"></div>');
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    const frame = dashboard.frameLocator('#pending-cue-fixture');
    const cue = frame.locator('#pending-cue');
    await expect(cue).toBeVisible();
    await cue.evaluate((element: HTMLElement) => { element.hidden = true; });
    await expect(result).toHaveText('Reading the synthetic panel…');
    if (settled === 'active search') {
      await frame.locator('ytd-transcript-search-box-renderer input').evaluate((input: HTMLInputElement) => {
        input.value = 'café';
        input.setAttribute('value', input.value);
      });
    } else {
      await cue.evaluate((element: HTMLElement, settled) => {
        const loading = element.parentElement!.querySelector('[role="progressbar"]')!;
        if (settled === 'removed') element.remove();
        else if (settled !== 'still hidden') {
          if (settled === 'changed') element.querySelector('.segment-text')!.textContent = 'Changed cue.';
          element.hidden = false;
        }
        loading.remove();
      }, settled);
    }
    if (settled === 'restored') {
      await expect(result).toContainText('"status": "success"');
      expect(JSON.parse(await result.innerText()).track).toMatchObject({ videoId: 'EXAMPLE0001', cues: [
        { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 4000, endMs: null, text: 'Bonjour, café & thé !' },
        { startMs: 750000, endMs: null, text: 'The last cue is long before the end.' },
      ] });
    } else {
      await expect(result).toHaveText('{ "status": "incomplete" }', { timeout: 3_000 });
    }
    await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
  });
}

test('wakes on a search input event in a same-origin iframe', async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await dashboard.evaluate(() => {
    const implementation = document.implementation;
    const createDocument = implementation.createHTMLDocument;
    implementation.createHTMLDocument = () => {
      implementation.createHTMLDocument = createDocument;
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const fixture = frame.contentDocument!;
      new MutationObserver((_, observer) => {
        const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
        const search = fixture.querySelector<HTMLInputElement>('ytd-transcript-search-box-renderer input');
        if (!list || !search) return;
        observer.disconnect();
        list.replaceChildren();
        list.insertAdjacentHTML('beforeend', '<div role="progressbar"></div>');
        document.addEventListener('update-fixture-search', () => {
          search.value = 'café';
          const EventConstructor = fixture.defaultView?.Event ?? Event;
          search.dispatchEvent(new EventConstructor('input', { bubbles: true }));
        }, { once: true });
        document.body.dataset.searchFixtureReady = 'true';
      }).observe(fixture, { childList: true, subtree: true });
      return fixture;
    };
  });
  await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
  await expect(dashboard.locator('body')).toHaveAttribute('data-search-fixture-ready', 'true');
  const result = dashboard.getByRole('status');
  await expect(result).toHaveText('Reading the synthetic panel…');
  await dashboard.evaluate(() => document.dispatchEvent(new Event('update-fixture-search')));
  await expect(result).toHaveText('{ "status": "incomplete" }', { timeout: 2_000 });
  await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
});

for (const foreign of ['panel', 'menu'] as const)
test(`reads and closes only the linked panel with nested foreign evidence in Chromium (${foreign})`, async ({ dashboard }) => {
  await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
  await dashboard.evaluate(foreign => {
    const implementation = document.implementation;
    const createDocument = implementation.createHTMLDocument;
    implementation.createHTMLDocument = () => {
      implementation.createHTMLDocument = createDocument;
      const frame = document.createElement('iframe');
      frame.id = 'panel-ownership-fixture';
      frame.dataset.ownedClosed = 'false';
      frame.dataset.foreignClosed = 'false';
      frame.dataset.foreignPaused = 'false';
      document.body.append(frame);
      const fixture = frame.contentDocument!;
      new MutationObserver((_, observer) => {
        const watch = fixture.querySelector('ytd-watch-flexy');
        if (foreign !== 'panel' && watch && !watch.querySelector('ytd-menu-popup-renderer')) {
          watch.insertAdjacentHTML('afterbegin', `<ytd-menu-popup-renderer><div class="html5-video-player playing-mode">
            <button class="ytp-play-button">Foreign pause</button>
          </div></ytd-menu-popup-renderer>`);
          watch.querySelector('ytd-menu-popup-renderer button')!.addEventListener('click', event => {
            frame.dataset.foreignPaused = 'true';
            event.stopPropagation();
          });
        }
        const list = fixture.querySelector('ytd-transcript-segment-list-renderer');
        if (!list?.firstElementChild) return;
        observer.disconnect();
        const body = list.parentElement!;
        body.querySelector('button')!.addEventListener('click', () => { frame.dataset.ownedClosed = 'true'; });
        list.outerHTML = `<transcript-segment-view-model>
          <div class="ytwTranscriptSegmentViewModelTimestamp">0:01</div><span role="text">Owned cue.</span>
        </transcript-segment-view-model>`;
        const surface = foreign === 'panel' ? 'ytd-engagement-panel-section-list-renderer' : 'ytd-menu-popup-renderer';
        const cue = `<transcript-segment-view-model>
          <div class="ytwTranscriptSegmentViewModelTimestamp">${foreign === 'panel' ? '0:07' : '0:02'}</div>
          <span role="text">Foreign cue.</span>
        </transcript-segment-view-model>`;
        body.insertAdjacentHTML('beforeend', `<${surface}
          visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED" data-synthetic-video-id="EXAMPLE0002"
          data-synthetic-track-id="foreign-track">
          <button aria-label="Close transcript"></button>${cue}
        </${surface}>`);
        body.lastElementChild!.querySelector('button')!.addEventListener('click', event => {
          frame.dataset.foreignClosed = 'true';
          event.stopPropagation();
        });
        body.append(body.querySelector(':scope > button')!);
      }).observe(fixture, { childList: true, subtree: true });
      return fixture;
    };
  }, foreign);
  await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
  await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
  const result = dashboard.getByRole('status');
  await expect.soft(result).toContainText('"status": "success"', { timeout: 7_000 });
  expect.soft(JSON.parse(await result.innerText())).toMatchObject({
    status: 'success', track: { videoId: 'EXAMPLE0001', trackKey: 'panel:modern-intro',
      cues: [{ startMs: 1000, endMs: null, text: 'Owned cue.' }] },
  });
  const frame = dashboard.locator('#panel-ownership-fixture');
  expect.soft(await frame.getAttribute('data-foreign-paused')).toBe('false');
  expect.soft(await frame.getAttribute('data-foreign-closed')).toBe('false');
  expect.soft(await frame.getAttribute('data-owned-closed')).toBe('true');
  await expect(dashboard.locator('#interactions')).toHaveText('pause, expand description, open transcript, close transcript');
});

for (const layout of ['modern', 'legacy'] as const) {
  // Cover each visibility outcome with both layouts and both placements.
  const hiddenLists = layout === 'modern' ? [[false, true], [true, false]] : [[false, false], [true, true]];
  for (const [nested, visibleDescendant] of hiddenLists) {
    test(`checks a hidden ${layout} cue list in Chromium (nested: ${nested}, visible descendant: ${visibleDescendant})`, async ({ dashboard }) => {
      await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
      await dashboard.evaluate(({ layout, nested, visibleDescendant }) => {
        const implementation = document.implementation;
        const createDocument = implementation.createHTMLDocument;
        implementation.createHTMLDocument = () => {
          implementation.createHTMLDocument = createDocument;
          const frame = document.createElement('iframe');
          document.body.append(frame);
          const fixture = frame.contentDocument!;
          const style = fixture.createElement('style');
          style.textContent = '.hidden-list { visibility: hidden; } .visible-cue-text { visibility: visible; }';
          fixture.head.append(style);
          new MutationObserver((_, observer) => {
            const list = fixture.querySelector(layout === 'modern' ? 'ytd-transcript-segment-list-renderer' : 'ytd-transcript-body-renderer');
            if (!list?.firstElementChild) return;
            observer.disconnect();
            const extra = list.cloneNode(true) as Element;
            extra.classList.add('hidden-list');
            const text = extra.querySelector(layout === 'modern' ? '.segment-text' : '.cue')!;
            text.textContent = 'Other cue.';
            if (visibleDescendant) text.classList.add('visible-cue-text');
            if (nested) list.append(extra);
            else list.before(extra);
          }).observe(fixture, { childList: true, subtree: true });
          return fixture;
        };
      }, { layout, nested, visibleDescendant });
      await dashboard.getByLabel('Scenario').selectOption({
        label: layout === 'modern' ? 'Modern layout, English interface' : 'Legacy layout, French interface',
      });
      await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
      const result = dashboard.getByRole('status');
      if (visibleDescendant) {
        await expect(result).toHaveText('{ "status": "ambiguous" }');
      } else {
        await expect(result).toContainText('"status": "success"');
        const { track } = JSON.parse(await result.innerText());
        expect(track.videoId).toBe('EXAMPLE0001');
        expect(track.cues[0]).toEqual(layout === 'modern'
          ? { startMs: 1000, endMs: null, text: 'Welcome to the synthetic transcript.' }
          : { startMs: 2000, endMs: null, text: 'Ancienne mise en page.' });
      }
    });
  }

  test(`preserves visible block boundaries and contiguous inline cue text in a ${layout} Chromium fixture`, async ({ dashboard }) => {
    const requests: string[] = [];
    dashboard.context().on('request', request => {
      if (!request.url().startsWith('chrome-extension://')) requests.push(request.url());
    });
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(layout => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument;
      implementation.createHTMLDocument = () => {
        implementation.createHTMLDocument = createDocument;
        const frame = document.createElement('iframe');
        frame.id = 'cue-rendering-fixture';
        document.body.append(frame);
        const fixture = frame.contentDocument!;
        const style = fixture.createElement('style');
        style.textContent = '.block { display: block; } .inline { display: inline; } .gone { display: none; }'
          + '.invisible { visibility: hidden; } .shown { visibility: visible; }';
        fixture.head.append(style);
        new MutationObserver((_, observer) => {
          const cue = fixture.querySelector<HTMLElement>(layout === 'modern' ? '.segment-text' : '.cues');
          if (!cue) return;
          observer.disconnect();
          cue.innerHTML = (layout === 'modern' ? '<div><span>Bon</span><em>jour</em></div><span class="block">tout</span>'
            + '<div class="gone">hidden block</div><span>le</span> <div class="inline">mon</div>'
            + '<div class="invisible">hidden text</div><div></div><span>de</span><div>!</div>'
            : '<span class="cue">Bon</span><em class="cue">jour</em><br><span class="cue">tout</span> '
            + '<span class="cue">le</span> <div class="cue inline">mon</div><br class="gone">'
            + '<div class="invisible">hidden text</div><div></div><span class="cue">de</span>'
            + '<span class="cue block">!</span>')
            + '<div class="cue invisible">Hidden<span class="shown">First</span></div>'
            + '<div class="cue invisible"><span class="shown">second</span>hidden</div>';
          const [first, second] = cue.querySelectorAll('.shown');
          frame.dataset.separateLines = String(first.getBoundingClientRect().top < second.getBoundingClientRect().top);
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, layout);
    await dashboard.getByLabel('Scenario').selectOption({
      label: layout === 'modern' ? 'Modern layout, English interface' : 'Legacy layout, French interface',
    });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText('"status": "success"');
    const { track } = JSON.parse(await result.innerText());
    expect(track.videoId).toBe('EXAMPLE0001');
    expect(track.cues[0])
      .toEqual({ startMs: layout === 'modern' ? 1000 : 2000, endMs: null, text: 'Bonjour tout le monde ! First second' });
    await expect(dashboard.locator('#cue-rendering-fixture')).toHaveAttribute('data-separate-lines', 'true');
    expect(requests).toEqual([]);
  });
}

for (const connected of [true, false]) {
  test(`preserves cue text across table cells in a ${connected ? 'connected' : 'detached'} Chromium document`, async ({ dashboard }) => {
    await dashboard.getByRole('link', { name: 'Read a synthetic transcript panel' }).click();
    await dashboard.evaluate(connected => {
      const implementation = document.implementation;
      const createDocument = implementation.createHTMLDocument.bind(implementation);
      implementation.createHTMLDocument = title => {
        implementation.createHTMLDocument = createDocument;
        let fixture: Document;
        if (connected) {
          const frame = document.createElement('iframe');
          document.body.append(frame);
          fixture = frame.contentDocument!;
          const style = fixture.createElement('style');
          style.textContent = '.table { display: table; } .cell { display: table-cell; } .gone { display: none; }';
          fixture.head.append(style);
        } else {
          fixture = createDocument(title);
        }
        new MutationObserver((_, observer) => {
          const cue = fixture.querySelector('.segment-text');
          if (!cue) return;
          observer.disconnect();
          cue.innerHTML = connected
            ? '<span class="table"><span class="cell"><b>Go</b><i>od</i></span>'
              + '<span class="cell gone">Hidden</span><span class="cell">morning.</span></span>'
            : '<table><tr><th><b>Go</b><i>od</i></th><td hidden>Hidden</td><td>morning.</td></tr></table>';
        }).observe(fixture, { childList: true, subtree: true });
        return fixture;
      };
    }, connected);
    await dashboard.getByLabel('Scenario').selectOption({ label: 'Modern layout, English interface' });
    await dashboard.getByRole('button', { name: 'Read synthetic panel' }).click();
    const result = dashboard.getByRole('status');
    await expect(result).toContainText('"status": "success"');
    const { track } = JSON.parse(await result.innerText());
    expect(track.videoId).toBe('EXAMPLE0001');
    expect(track.cues[0]).toEqual({ startMs: 1000, endMs: null, text: 'Good morning.' });
  });
}

test('the built watch-page script answers identity and leaves transcript-panel requests unanswered', async ({
  context,
  extensionWorker,
}) => {
  const page = await context.newPage();
  await page.goto(watchUrl);
  await page.bringToFront();
  const send = (message: unknown) => extensionWorker.evaluate(async (payload) => {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id === undefined) throw new Error('The fixture tab is unavailable.');
    return chrome.tabs.sendMessage(activeTab.id, payload).then(
      (response: unknown) => ({ response: response ?? null }),
      (error: unknown) => ({ error: String(error) }),
    );
  }, message);

  await expect(async () => {
    expect(await send({ type: 'watch-video-identity' })).toEqual({ response: { videoId: 'EXAMPLE0001' } });
  }).toPass({ timeout: 5_000 });
  const answer = await send({
    type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001', generation: 1, videoId: 'EXAMPLE0001', budgetMs: 1000,
  });
  if ('error' in answer) {
    expect(answer.error).toMatch(/message (?:port|channel) closed|receiving end does not exist/i);
  } else {
    expect(answer).toEqual({ response: null });
  }
});

test('the built extension keeps its permissions and a self-contained content script', async () => {
  const manifest = JSON.parse(await readFile(resolve('dist/manifest.json'), 'utf8')) as Record<string, unknown>;
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
  const entries = await readdir(resolve('dist'));
  expect(entries.sort()).toEqual([
    'assets', 'background.js', 'captions.html', 'captions.js', 'content.js',
    'dashboard.html', 'dashboard.js', 'manifest.json', 'panel.html', 'panel.js',
  ]);
  for (const asset of await readdir(resolve('dist/assets'), { withFileTypes: true })) {
    expect(asset.isFile()).toBe(true);
    expect(asset.name).toMatch(/^[\w-]+\.(css|js)$/);
  }
  const worker = await readFile(resolve('dist/background.js'), 'utf8');
  expect(worker).toContain('local-inputs');
  expect(worker).not.toContain('DEMOVID');
  expect(manifest.permissions).toEqual(['alarms']);
  expect(manifest.host_permissions).toBeUndefined();
  expect(manifest.content_scripts).toEqual([{
    matches: ['https://www.youtube.com/*', 'https://youtube.com/*', 'https://m.youtube.com/*'], js: ['content.js'],
  }]);
  const content = await readFile(resolve('dist/content.js'), 'utf8');
  expect(content).not.toMatch(/^\s*import\b|\bexport\s*\{/m);
  expect(content).toContain('watch-video-identity');
  expect(content).not.toContain('transcript-panel');

  const scripts = (await readdir(resolve('dist'), { recursive: true })).filter(file => file.endsWith('.js'));
  const bundles = await Promise.all(scripts.map(file => readFile(resolve('dist', file), 'utf8')));
  for (const [index, bundle] of bundles.entries()) {
    expect(bundle, scripts[index]).not.toContain('transcript-panel.ready');
  }
});
