# YouTube catalog discovery

The catalog discovers the accessible uploads of one YouTube channel without
opening watch pages. A separate import operation accepts one known video URL.
Both entry points use the YouTube Data API v3 and write normalized records to
the [local IndexedDB store](storage.md).

## Local configuration

Enable YouTube Data API v3 and obtain an API key in your own Google Cloud
project. Restrict the key to YouTube Data API v3 and supply it at runtime as
the `apiKey` option in `new YoutubeCatalog({ apiKey })`. Keep the key out
of source files, snapshots, build-time variables, and logs. The caller
supplies the key locally. The provider holds it in memory and sends it via
`x-goog-api-key` to the fixed Google API origin. Requests omit browser
credentials and reject redirects. Browser sign-in, Premium, and caption
authorization are independent of this key.

Use **Apply inputs** in the [dashboard](../README.md#collect-and-export)
for batch discovery. The standalone TypeScript APIs live under `src/providers/`. The
[repository's test harness](development.md#test-the-catalog-with-synthetic-data)
exercises the catalog using deterministic HTTP responses and an isolated
database, with a synthetic key supplied by the test.

## Inputs and operations

- `start(input, jobId, { signal })` resolves a channel and creates a paused
  job with the supplied unique ID. Use a handle such as `@example`, a stable
  `UC…` channel ID, a channel handle URL, or a canonical `/channel/UC…` URL.
  For legacy `/user/`, `/c/` and custom paths, copy the channel's current
  handle or stable ID from YouTube.
- `resume(jobId, { signal })` reads the saved job and resolves the channel
  again by stable ID before continuing. A completed job can be read through
  the same operation. Use a fresh job ID for an incremental scan.
- `importVideo(input, signal)` verifies the video and channel using the API
  and persists the source record. Use an explicit `/watch?v=…`, `/shorts/…`
  or `/live/…` URL. The stored URL always uses the canonical watch form.

URLs must use HTTPS on `youtube.com`, `www.youtube.com`, or
`m.youtube.com`. The catalog validates inputs before sending requests.
The caller can inject `fetch` and a clock, or override the default
15-second request timeout within a 60-second maximum.

## Discovery and recovery

1. [`channels.list`](https://developers.google.com/youtube/data/reference/rest/v3/channels/list)
   resolves the ID and obtains the uploads playlist. The channel handle is
   recorded when the API confirms the handle lookup or returns a handle
   in `snippet.customUrl`.
2. [`playlistItems.list`](https://developers.google.com/youtube/data/reference/rest/v3/playlistItems/list)
   follows page tokens with up to 50 entries per request.
3. [`videos.list`](https://developers.google.com/youtube/data/reference/rest/v3/videos/list)
   retrieves `snippet`, `contentDetails`, `liveStreamingDetails`, and
   `status` in batches of at most 50 unique IDs. Unrelated or conflicting
   video and channel identities cause the page to fail before persistence.
4. `CorpusStore.recordDiscoveryPage` commits the normalized video records,
   new job items, cursor and revision in one transaction. Completion is
   committed with the final page. The inventory includes stable IDs whose
   video detail was omitted. A returned item with an identifiable ID and
   malformed metadata is recorded as `metadata_error`.

Discovery returns the committed inventory, availability counts, a completion
flag, a classified error when interrupted, and descriptions of scope
limitations. New live or upcoming items are deferred. An archived stream is
eligible like any other available upload. The catalog retains Shorts and
regular videos together without inferring the format from runtime.

Resume after resolving an authorization, quota, network, or storage error.
For a stale checkpoint, resume from the current revision. On a repeated or
expired token, use `resume(jobId, { restart: true })` to clear the
continuation and restart from page one. The new revision fences old writes.
The recovered inventory includes entries committed before the restart,
deduplicated by video ID. Existing job items and transcript tracks retain
their state. Scans with more than 1,000 pages can continue in another
invocation using the saved cursor.

The provider makes one attempt per request. When Google supplies
`Retry-After` on a quota, rate or service error, the same provider instance
waits for the indicated time by rejecting early requests, and exposes the
epoch time as `error.retryAt`. The provider records the HTTP status and
deadline when headers arrive. A completed error body can refine the code.
If the body stalls, a 429 still pauses the [job runner](jobs.md) and its
deadline survives a restart. Standalone callers must honor that time when
resuming with a new provider instance. API failures use fixed messages and codes based on the
[API error reference](https://developers.google.com/youtube/data/reference/rest/v3/errors).

## Metadata and coverage

Output uses the [video resource fields](https://developers.google.com/youtube/data/reference/rest/v3/videos).
Titles and descriptions preserve the source text, including line breaks.
An explicit empty description stays empty. An omitted description,
publication timestamp, or duration is represented as unknown. The
publication timestamp comes from the video's `snippet.publishedAt`. An
explicitly private or unlisted video has an unknown publication date because
the API field may represent its upload time. The adapter uses
`defaultAudioLanguage` for original language when valid, and uses `und`
otherwise. Chapter, author, and speaker information stays unknown.

Completion refers to exhausting the playlist pagination returned in that
scan. The uploads playlist can change during pagination. Unlisted, private,
removed, and otherwise inaccessible uploads can be absent, and a missing
video detail gives no verified reason for its absence. An explicit import can
find an accessible unlisted video if the operator already has the URL.
Metadata access conveys no playback or caption permissions.
