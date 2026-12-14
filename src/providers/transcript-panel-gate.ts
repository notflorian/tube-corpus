/**
 * Operator decision for live acquisition through YouTube's visible transcript panel.
 *
 * Live acquisition stays disabled until an operator has authorized the intended content and a bounded live validation
 * has succeeded. Enabling it is a reviewed source change that records both references here; no runtime setting,
 * extension message, storage value or page action can change it. Synthetic documents never contact YouTube, so the
 * gate does not apply to them.
 */
export type TranscriptPanelGate =
  | { readonly live: 'disabled'; readonly reason: 'live_validation_incomplete' }
  | { readonly live: 'enabled'; readonly authorization: string; readonly validation: string; readonly foreground?: true };

export const transcriptPanelGate: TranscriptPanelGate = Object.freeze({
  live: 'disabled',
  reason: 'live_validation_incomplete',
});
