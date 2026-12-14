import { describe, expect, it } from 'vitest';
import {
  isExtensionSender, isPanelReady, parsePanelRequest, parsePanelResponse, type PanelReadRequest,
} from '../../src/content/panel-protocol';
import { parsePanelTimestamp, urlVideoId } from '../../src/content/transcript-panel-dom';

const runtimeId = 'abcdefghijklmnopabcdefghijklmnop';
const request: PanelReadRequest = {
  type: 'transcript-panel.read', requestId: '00000000-0000-4000-8000-000000000001', generation: 3, videoId: 'EXAMPLE0001', budgetMs: 5_000,
};
const response = (outcome: unknown, overrides: Record<string, unknown> = {}) => ({
  type: 'transcript-panel.result', requestId: request.requestId, generation: 3, videoId: 'EXAMPLE0001', outcome, ...overrides,
});
const transcript = { syntheticTrackId: 'fixture.fr:main_2', language: 'fr', captionType: 'unknown',
  cues: [{ startMs: 0, text: 'Salut' }, { startMs: 0, text: 'Salut' }] };

describe('panel request validation', () => {
  it('accepts exact read and cancel requests', () => {
    expect(parsePanelRequest(request)).toEqual(request);
    const cancel = { type: 'transcript-panel.cancel', requestId: request.requestId, generation: 3, videoId: 'EXAMPLE0001' };
    expect(parsePanelRequest(cancel)).toEqual(cancel);
  });

  it.each([
    ['an arbitrary URL field', { ...request, url: 'https://example.com/' }],
    ['a fetch command', { ...request, type: 'fetch', url: 'https://www.youtube.com/api' }],
    ['a script field', { ...request, script: 'alert(1)' }],
    ['an invalid video ID', { ...request, videoId: 'EXAMPLE00012' }],
    ['a zero generation', { ...request, generation: 0 }],
    ['a fractional generation', { ...request, generation: 1.5 }],
    ['a free-form request ID', { ...request, requestId: 'anything' }],
    ['an excessive budget', { ...request, budgetMs: 120_001 }],
    ['a zero budget', { ...request, budgetMs: 0 }],
    ['a missing budget', { ...request, budgetMs: undefined }],
    ['the identity message', { type: 'watch-video-identity' }],
    ['an array', [request]],
    ['null', null],
  ])('rejects %s', (_, message) => {
    expect(parsePanelRequest(message)).toBeNull();
  });
});

describe('panel response validation', () => {
  it('accepts a correlated transcript or failure', () => {
    expect(parsePanelResponse(response({ status: 'read', transcript }), request)).toEqual({ status: 'read', transcript });
    expect(parsePanelResponse(response({ status: 'auth_required' }), request)).toEqual({ status: 'auth_required' });
  });

  it('accepts a track ID at the maximum length that fits the storage key', () => {
    const outcome = { status: 'read', transcript: { ...transcript, syntheticTrackId: 'a'.repeat(122) } };
    expect(parsePanelResponse(response(outcome), request)).toEqual(outcome);
  });

  it.each([undefined, null, '', 42, ':leading', ' track', 'track\n', 'track/other', 'a'.repeat(123)])(
    'rejects an invalid synthetic track ID %j', syntheticTrackId => {
      expect(parsePanelResponse(response({ status: 'read', transcript: { ...transcript, syntheticTrackId } }), request)).toBeNull();
    });

  it('rejects a missing track identity and extra transcript fields', () => {
    const { language, captionType, cues } = transcript;
    expect(parsePanelResponse(response({ status: 'read', transcript: { language, captionType, cues } }), request)).toBeNull();
    expect(parsePanelResponse(response({ status: 'read', transcript: { ...transcript, trackKey: 'panel:other' } }), request)).toBeNull();
  });

  it.each([
    ['cue count', Array(50_001).fill(transcript.cues[0])],
    ['cue size', [{ startMs: 0, text: 'a'.repeat(65_537) }]],
    ['aggregate text', Array(129).fill({ startMs: 0, text: 'a'.repeat(65_536) })],
  ])('rejects a transcript above the %s limit', (_, cues) => {
    expect(parsePanelResponse(response({ status: 'read', transcript: { ...transcript, cues } }), request)).toBeNull();
  });

  it.each([
    ['another request ID', response({ status: 'no_captions' }, { requestId: '00000000-0000-4000-8000-000000000002' })],
    ['an older generation', response({ status: 'no_captions' }, { generation: 2 })],
    ['another video', response({ status: 'no_captions' }, { videoId: 'EXAMPLE0002' })],
    ['an unknown status', response({ status: 'success' })],
    ['an outcome with extra fields', response({ status: 'no_captions', detail: 'x' })],
    ['an extra top-level field', response({ status: 'no_captions' }, { url: 'https://example.com/' })],
    ['a sub-second offset', response({ status: 'read', transcript: { ...transcript, cues: [{ startMs: 1500, text: 'x' }] } })],
    ['an end offset', response({ status: 'read', transcript: { ...transcript, cues: [{ startMs: 1000, endMs: 2000, text: 'x' }] } })],
    ['a non-string language', response({ status: 'read', transcript: { ...transcript, language: 42 } })],
    ['a manual caption claim', response({ status: 'read', transcript: { ...transcript, captionType: 'manual' } })],
    ['duplicate CC choices', response({ status: 'read', transcript: { ...transcript, language: null, trackOptions: ['fr:standard', 'fr:standard'] } })],
    ['arbitrary CC labels', response({ status: 'read', transcript: { ...transcript, language: null, trackOptions: ['fr:manual'] } })],
    ['CC choices overriding a label', response({ status: 'read', transcript: { ...transcript, trackOptions: ['en:automatic'] } })],
    ['timing evidence without a menu', response({ status: 'read', transcript: { ...transcript, alignedAutomatic: 'fr' } })],
    ['timing evidence for the wrong options', response({ status: 'read', transcript: {
      ...transcript, language: null, trackOptions: ['fr:standard', 'fr:automatic'], alignedAutomatic: 'en', cues: [...transcript.cues, ...transcript.cues],
    } })],
    ['too few boundaries for timing evidence', response({ status: 'read', transcript: {
      ...transcript, language: null, trackOptions: ['fr:standard', 'fr:automatic'], alignedAutomatic: 'fr',
    } })],
    ['no response', undefined],
  ])('rejects %s', (_, value) => {
    expect(parsePanelResponse(value, request)).toBeNull();
  });

  it('accepts only an exact ready announcement', () => {
    expect(isPanelReady({ type: 'transcript-panel.ready' })).toBe(true);
    expect(isPanelReady({ type: 'transcript-panel.ready', videoId: 'EXAMPLE0001' })).toBe(false);
  });
});

describe('message senders', () => {
  it('accepts only this extension own pages', () => {
    expect(isExtensionSender({ id: runtimeId, url: `chrome-extension://${runtimeId}/captions.html` }, runtimeId)).toBe(true);
    expect(isExtensionSender({ id: runtimeId, url: 'https://www.youtube.com/watch?v=EXAMPLE0001', tab: { id: 4 } as chrome.tabs.Tab }, runtimeId)).toBe(false);
    expect(isExtensionSender({ id: 'otherextensionidotherextensionid', url: 'chrome-extension://otherextensionidotherextensionid/x.html' }, runtimeId)).toBe(false);
    expect(isExtensionSender({ id: runtimeId, url: `chrome-extension://${runtimeId}.evil.test/x.html` }, runtimeId)).toBe(false);
    expect(isExtensionSender({ id: runtimeId }, runtimeId)).toBe(false);
  });
});

describe('displayed timestamps', () => {
  it.each([
    ['0:00', 0], ['0:07', 7_000], ['12:30', 750_000], ['59:59', 3_599_000], ['1:00:00', 3_600_000], ['1:02:03', 3_723_000],
    ['10:00:01', 36_001_000], ['‎1:02:03‎', 3_723_000], ['١:٠٢', 62_000], ['۱۲:۰۵', 725_000],
    [' 0:05 ', 5_000],
  ])('reads %j as whole seconds', (text, ms) => {
    expect(parsePanelTimestamp(text)).toBe(ms);
  });

  it.each(['', '5', '0:60', '60:00', '1:60:00', '1:2:03', '0:05.250', '-0:05', '1h02', '0:05 PM', 'abc'])('rejects %j', text => {
    expect(parsePanelTimestamp(text)).toBeNull();
  });
});

describe('URL identity', () => {
  it('reads only the canonical watch URL', () => {
    expect(urlVideoId('https://www.youtube.com/watch?v=EXAMPLE0001')).toBe('EXAMPLE0001');
    expect(urlVideoId('https://www.youtube.com/watch?v=EXAMPLE0001&t=30s')).toBe('EXAMPLE0001');
    expect(urlVideoId('https://WWW.YOUTUBE.COM:443/watch?v=EXAMPLE0001')).toBe('EXAMPLE0001');
    expect(urlVideoId('https://www.youtube.com/watch?v=EXAMPLE0001&v=EXAMPLE0002')).toBeNull();
    expect(urlVideoId('https://www.youtube.com/shorts/EXAMPLE0001')).toBeNull();
    expect(urlVideoId('https://evil.test/watch?v=EXAMPLE0001')).toBeNull();
    expect(urlVideoId('http://www.youtube.com/watch?v=EXAMPLE0001')).toBeNull();
  });

  it.each(['www.youtube.com:444', 'example@www.youtube.com', ':example@www.youtube.com'])(
    'rejects a matching watch path with authority %j', authority => {
      expect(urlVideoId(`https://${authority}/watch?v=EXAMPLE0001`)).toBeNull();
    },
  );
});
