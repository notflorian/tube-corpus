const messages = {
  invalid_input: 'Enter a valid YouTube channel or video input.',
  invalid_configuration: 'Supply a local YouTube Data API key and a request timeout between 1 and 60000 milliseconds.',
  unsupported_channel_url: 'Use the YouTube @handle or canonical channel ID in place of this legacy URL.',
  channel_not_found: 'The YouTube Data API did not return this channel.',
  video_not_found: 'The YouTube Data API did not return this video.',
  playlist_not_found: 'The YouTube Data API did not return the uploads playlist.',
  authorization: 'Check the local YouTube Data API key, its restrictions, and API access.',
  quota_exceeded: 'The YouTube Data API quota is exhausted. Resume once quota is available.',
  rate_limited: 'YouTube rate limited this request. Wait before resuming.',
  network: 'The YouTube Data API request failed in transit or the service was temporarily unavailable.',
  timeout: 'The YouTube Data API request reached its time limit.',
  cancelled: 'Catalog discovery was cancelled.',
  invalid_page_token: 'The uploads continuation token is invalid or expired. Restart discovery from page one.',
  repeated_page_token: 'The uploads continuation token repeated. Restart discovery from page one.',
  pagination_limit: 'The scan reached its per-run page limit. Resume from the saved checkpoint.',
  malformed_response: 'The YouTube Data API response contained missing or malformed metadata.',
  identity_mismatch: 'The catalog response did not match the requested identities.',
  api_request: 'The YouTube Data API rejected the request.',
  storage: 'The local catalog could not be saved or read. Check the local database and retry.',
  stale_discovery: 'The discovery checkpoint changed. Resume from the current checkpoint.',
  discovery_not_found: 'No discovery job exists with that ID.',
  discovery_closed: 'This discovery job is closed. Start a new job to rescan.',
  discovery_conflict: 'This discovery job ID already exists. Resume that job or use a new ID.',
} as const;

export type CatalogErrorCode = keyof typeof messages;

/** Fixed messages keep credentials, raw responses, and transport diagnostics out of errors. */
export class CatalogError extends Error {
  override readonly name = 'CatalogError';

  constructor(readonly code: CatalogErrorCode, readonly retryAt: number | null = null) {
    super(messages[code]);
  }
}

export function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CatalogError('cancelled');
}
