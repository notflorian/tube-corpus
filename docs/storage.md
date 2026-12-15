# Source records and durable storage

The domain model lives in `src/domain/` and the IndexedDB persistence layer in
`src/storage/`. Storage is independent of Chrome tabs, acquisition providers,
UI rendering, and authentication. It calls the pure export module before accepting a complete result. IndexedDB is the source of truth;
no state lives in service-worker globals.

## Domain records

| Record | Identity | Notes |
| --- | --- | --- |
| `Channel` | `channelId` | Name, optional `@handle`, canonical `https://www.youtube.com/channel/<id>` URL. |
| `Video` | `videoId` | Channel snapshot, canonical watch URL, `availability`, `metadata`, and optional `liveState` when evidenced. |
| `TranscriptTrack` | `videoId` + `trackKey` | Actual caption language, original language, caption type, translation and completeness flags, source, extractor, timestamps, quality flags, source revision, hashes, and cues. |
| `Job` | `jobId` | Channel, options, status, discovery checkpoint, timestamps, and sanitized error. |
| `JobItem` | `jobId` + `videoId` | Per-video status, attempts, retry time, lease, fencing generation, track reference, and sanitized error. |

Video metadata keeps unknown values explicit. `publishedAt` is null or
carries its precision (`date` or `timestamp`), `durationMs` is null or
milliseconds, and `language` is a canonical BCP 47 tag or `und`. A
description is either `{ status: 'available', text }`, where `text` may be
empty, or `{ status: 'unavailable' }`. `metadata` is required for available
videos and may be null otherwise. Storing a video without metadata keeps the
last known metadata. If a previously accessible video returns partial
metadata after becoming unavailable or restricted, the store keeps the
previously known fields that are now unknown.

A discovery entry with unpaired UTF-16 surrogates in the video or channel
text becomes a metadata error for that item. The rest of the page commits
normally. The runner also flags affected legacy records for review before
calling a caption provider. Rescan with corrected metadata to recover.
When access is restricted, each known field survives until the provider
supplies its replacement. A malformed legacy field retained for review
blocks export until corrected, without discarding valid neighboring fields.
Direct video writes reject malformed Unicode without replacing valid data.
A legacy track that fails canonical validation during reuse remains stored
for review. Request a refresh for that video to replace it with a validated
track. Other eligible videos continue processing.

Cues store `startMs`, nullable `endMs`, and verbatim `text` in source order.
Offsets are nonnegative safe integers. Start offsets never decrease, and an
end offset is never before its start. Cues that render to the same second
remain separate. A track language may be `und`; the synthetic acquisition
proof still requires a known language.

Validators copy only contract fields. Extra properties, such as raw
responses or signed URLs, are therefore never persisted. Validation errors
name the field and rule without echoing its value.

## Schema

Database `tube-corpus`, schema version 2.

| Store | Key path | Indexes |
| --- | --- | --- |
| `channels` | `channelId` | none |
| `videos` | `videoId` | `byChannelId` (`channel.channelId`) |
| `tracks` | `[videoId, trackKey]` | `byVideoId` |
| `jobs` | `jobId` | `byChannelId`, `byStatus` |
| `jobItems` | `[jobId, videoId]` | `byJobId`, `byJobIdAndStatus`, `byVideoId` |
| `scheduler` | out-of-line key for global slot, catalog or provider cooldown | none |

Compound primary keys enforce uniqueness, so repeated upserts never create
duplicates. Titles and URL spellings are never part of an identity. Lease
expiry and retry times are epoch milliseconds. Record timestamps are UTC
ISO 8601 strings ending in `Z`, with up to nine fractional digits; adapters
convert numeric offsets to UTC before storage.

### Migrations

Version 2 adds only the scheduler store. Existing rows remain unchanged.
Missing failure counters start at zero. Jobs without a provider remain
available through the original repository APIs and are never auto-run.
New [runner jobs](jobs.md) use `reserveStep` instead of direct item claims.
The slot, its generation and any item claim are allocated together.
Renewal extends both deadlines. A stale release cannot clear a new slot.

`schemaVersion` in `src/storage/schema.ts` is the single version number.
Every schema change increments it and adds an `if (oldVersion < N)` step to
`upgrade`; released steps are never edited. Upgrades run inside the
version-change transaction, so a failed step leaves the previous schema
intact. Each connection closes itself on `versionchange`, so an extension
page holding an old connection does not block an upgrade. Opening a
database created by a newer version fails with `version_conflict` instead
of downgrading it.

## Transactions and errors

Each `CorpusStore` write method validates input before opening a
transaction. Related writes use one transaction with strict durability and resolve only
after commit. Transcript saves, reuse and export read a snapshot, render
and validate outside IndexedDB, then compare the video and track again
inside the write transaction. Web Crypto never holds a transaction open.
A changed snapshot raises `conflict`. Re-read before retrying. Saves also
check replay receipts and lease ownership again inside that transaction. Any error aborts and rolls back the whole
transaction. Callers must finish network work before calling the store.

Every failure is a `StorageError` with a stable `code`, such as
`invalid_input`, `identity_mismatch`, `illegal_transition`,
`lease_conflict`, `stale_claim`, `lease_expired`, `quota_exceeded`, or
`version_conflict`. Its fixed message contains no record content or browser
error text. Operational error details stored on jobs and items are
bounded, and URLs, header values, credential-like pairs, query or cookie
pairs, and long opaque tokens are redacted. Redaction deliberately
over-matches; rely on the error code for behavior.

## Job runner contract

- Standalone jobs require a stored channel. Runner jobs may queue a stable
  channel ID before resolution so the initial request can recover too.
  The runner stores the channel with the first page. `recordDiscoveryPage`
  requires a current step reservation for runner jobs. Standalone
  `CatalogDiscovery.resume` accepts only jobs without a provider.
  For either path, `recordDiscoveryPage`
  atomically upserts a page of videos, adds items for videos new to the job,
  and advances the cursor, completion flag, and revision. Available videos
  start `pending`. Live or upcoming, unavailable, restricted, and malformed
  entries start `deferred_live`, `unavailable`, `restricted`, and
  `needs_review` respectively.
  Pass the cursor and revision used to request the page as `expectedCursor`
  and `expectedRevision`. New jobs start with a null cursor and revision
  zero. For older checkpoints, pass `job.discovery.revision ?? 0`. Use a
  null continuation `cursor` for a complete page. An incomplete page without an explicit limit
  requires a different, non-null continuation cursor.
- An exact replay of the most recently accepted page returns the current
  job without writing. An internal fingerprint compares the normalized
  videos, both cursors, request revision, and completion flag. Any other
  page submitted against an outdated checkpoint fails with
  `stale_discovery`. Re-read the checkpoint to continue discovery. On
  overlapping pages, runner jobs reclassify unattempted items using the
  latest catalog availability. Explicit retries and prior acquisition
  results are preserved. Consumed cursors on the checkpoint let the
  [catalog](catalog.md) detect cycles after a restart.
- `restartDiscovery` compares the expected cursor and revision, then clears
  the cursor, consumed cursors, and replay fingerprint while incrementing the
  revision. It works on an incomplete, nonterminal job and retains the prior
  inventory and items. `getDiscoveryInventory` reads the job and its video
  records in a single transaction. Use a new job for incremental discovery
  after completion.
- Job statuses follow `jobTransitions` in `src/domain/jobs.ts`. `finished`
  and `cancelled` are terminal. A job can finish only after discovery is
  complete or explicitly limited, no item is `pending`, `running`, or `retryable_error`, and no
  `deferred_live` item awaits a scheduled retry.
- Item statuses follow `jobItemTransitions`. Only a claim moves an item to
  `running`. Only `saveTranscriptResult` or verified `reuseTrack` can complete an item. Only
  `requeueItem` can return a settled item to `pending`. Items of a finished
  or cancelled job cannot be requeued.
- Pausing or cancelling fences outstanding claims immediately and returns
  running items to pending. The revoked slot blocks another reservation
  until the owner releases it or it expires. A previously committed receipt
  remains valid.
- For a restriction on a current step, `setJobStatus` commits the catalog
  or provider deadline, job pause and claim revocation in one transaction.
  A fenced response can only extend the deadline. Like `extendCooldown`,
  this never shortens a newer cooldown.

### Leases

`claimItem` and `claimNextItem` claim items only for `running` jobs. An item
is eligible when it is `pending`, `retryable_error` with a due `retryAt`,
`deferred_live` with a due `retryAt`, or `running` under an expired lease.
A `deferred_live` item without `retryAt` waits for `requeueItem`. A claim increments the
item's `generation` and `attempts` and returns a `Claim`
`{ jobId, videoId, owner, generation, expiresAt }`.
Only one active lease may exist for a video across all jobs. Leases held by
items of finished or cancelled jobs do not block a claim. Granting a new
claim revokes any remaining leases for the video in other jobs in the same
transaction. An explicit claim on a leased video returns `lease_conflict`.
`claimNextItem` skips leased videos and continues looking for other eligible work.

Each lease-protected write checks atomically that the item is still
`running` with the same owner and generation. The generation fences a
replaced owner, including one that reuses the same worker identifier.
`renewLease`, `saveTranscriptResult`, and `recordItemOutcome` also require an
unexpired lease. Renewal keeps the later of the current expiry and the
requested deadline. `releaseLease` returns the item to `pending` and accepts an
expired lease that nobody has reclaimed. The store never renews leases or
retries work on its own.

### Results

`saveTranscriptResult(claim, track)` writes the track and the item
checkpoint in one transaction:

- A complete track replaces the stored track and sets the item to
  `completed`.
- An incomplete track never replaces a stored complete track. It is stored
  only when no complete track exists. The item becomes `needs_review` with
  error code `incomplete_transcript`.
- `contentRevision` counts precise changes including millisecond offsets,
  quality flags and provider `sourceRevision`. Extraction time and extractor
  version alone change neither revision nor canonical `updatedAt`.
- `updatedAt` starts at extraction time. Canonical track changes use the
  new extraction time. Metadata changes use the store clock. For a tied
  or older clock, advance to the next millisecond after the previous value.
  Changes hidden by canonical normalization preserve the timestamp.
- Successful saves record the accepting owner and an internal fingerprint of the precise
  source content on the job item. Repeating the same claim and content
  returns `duplicate: true` and the currently stored track, even after a
  later job refreshes that track. A different owner or source content fails
  with `stale_claim`. Earlier completed items without a receipt remain
  readable and return `stale_claim` on replay. The fingerprint is not a
  canonical source hash; it is used only for retries and has no effect on
  the renderer hashes. Without the Web Crypto API, saves fail with
  `unsupported_environment`.

`recordItemOutcome` settles an item without a transcript and leaves stored
tracks untouched. `retryAt` is required for `retryable_error`, optional for
`deferred_live`, and not allowed for other outcomes.

## Hashes and local export

`TranscriptTrack.hashes` caches the three [canonical hashes](transcript-markdown-format.md)
for this track as the default document. Incoming hashes are never trusted.
A change to the canonical video fields, description or chapters clears all
variant caches atomically with the video update. The original cues and
precise revisions remain intact, including when a shorter duration makes
a track ineligible. If the rendered seconds are unchanged, tighter
millisecond bounds clear only ineligible caches and preserve `updatedAt`.
The transaction rechecks the full video and track inputs, ignoring only
the derived hashes that a concurrent export can populate. Null hashes
mean that validation is needed.

Schema 2 needs no migration. Saving a complete result, reusing a compatible
track or exporting it as the default validates the serialized bytes and
fills missing hashes, including legacy nulls. The first backfill preserves
the recorded timestamp when the source has not changed. Failed validation
cannot commit a replacement track or a successful checkpoint. Incomplete
results have no canonical export.

Call `await store.exportMarkdown(videoId, trackKey)` for the default track
or pass `true` as the third argument for an additional track. The result
contains `path`, `documentId`, UTF-8 `bytes` and `hashes`. Additional exports
have a separate identity and never replace the default cache. Documents
are assembled in memory on demand. No file is written automatically.
See the [local example](development.md#inspect-a-canonical-export).
