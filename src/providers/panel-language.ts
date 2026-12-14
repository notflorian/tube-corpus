import type { PanelCue } from '../content/panel-protocol';

// Common function words, excluding short forms shared by both languages.
const french = new Set('avec aux dans des donc elle elles est être fait il ils les mais même nous on pas plus pour quand que qui sans ses sont sur tout une vous ça cette cet aussi bien comme peut avoir très'.split(' '));
const english = new Set('and are been but can could does for from has have her his how into just more not one our she should than that the their there these they this was what when which will with would you your'.split(' '));

/** A conservative language hint, never a track identifier on its own. */
export function panelLanguageHint(cues: readonly PanelCue[]): 'en' | 'fr' | null {
  const words = cues.flatMap(cue => cue.text.normalize('NFC').toLowerCase().match(/\p{L}+/gu) ?? []);
  if (words.length < 240) return null;
  let language: 'en' | 'fr' | null = null;
  for (let part = 0; part < 3; part++) {
    const section = words.slice(part * words.length / 3, (part + 1) * words.length / 3);
    const fr = section.filter(word => french.has(word));
    const en = section.filter(word => english.has(word));
    const winner = fr.length > en.length ? fr : en;
    if (new Set(winner).size < 6 || winner.length < section.length * 0.1
      || winner.length < 5 * Math.min(fr.length, en.length)) return null;
    const hint = winner === fr ? 'fr' : 'en';
    if (language && language !== hint) return null;
    language = hint;
  }
  return language;
}
