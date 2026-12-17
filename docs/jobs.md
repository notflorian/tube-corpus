# Sequential channel jobs

The worker processes one catalog page or one video per event. Build with
Node.js 24 LTS and reload the unpacked extension after upgrading. The worker uses
the existing `alarms` permission and
[schema 2](storage.md#migrations). Keep a separate profile for synthetic data.

## Entry points

`JobRunner` takes a store, an optional [catalog](catalog.md), and a map of
[caption providers](captions.md#selection-and-runner-integration) keyed by
transcript source. It accepts a clock and a timeout for testing. The normal
worker wires the YouTube Data API catalog and authorized JSON local imports.
The dashboard transfers a one-use MessagePort directly to the extension
service worker. The worker checks the dashboard client URL before accepting
a key and File references on that private port. Ordinary runtime commands
carry neither credentials nor raw files. Each file is read on demand.
The filename supplies an independent expected video ID. The adapter verifies
the JSON identity, metadata and cues. The normalized results persist locally.

**Apply inputs** replaces the in-memory set while idle or paused. If another
command holds the lock, the worker rejects the change immediately. Wait for
that command to finish and pause any running collection before trying again.
The dashboard and worker share a ten-second deadline starting before the
handshake. The worker discards expired changes before replacing inputs. Reapply
after worker eviction or browser restart. Missing catalog configuration
pauses discovery. An empty file map pauses acquisition as `auth_required`.
A missing or unreadable individual file produces `local_input_missing`.
Correct the files before retrying. Reopening the dashboard reads the current
snapshot without issuing a wake or changing the job. Existing worker alarms
continue independently. The manual session check, OAuth single-track page
and disabled live panel do not authorize a batch.

Only the extension dashboard can send `chrome.runtime.sendMessage` commands
with `type: 'jobs'`, an `action` and a `jobId`. The response is a progress
snapshot or a safe error code. The optional `wake` action needs no ID and
requests one scheduler step.

- `dashboard` lists runner jobs and reads a selected snapshot. The dashboard
  checks current tracks one at a time against the recorded language and
  source. For older rows it uses the available fallback language and job
  policy. A changed selection appears as `needs_review` with reason
  `selection_changed`. Start a compatible scan or refresh completed tracks.
  Each read checks that the video belongs to the job channel and validates
  cue and chapter bounds without rendering Markdown. Invalid metadata or timing
  (`invalid_input`), a missing key (`missing_selection`) or a missing record
  (`not_found`) also appears as `needs_review`. These rows offer neither
  download nor retry. The original completion checkpoint remains intact.
- `launch` validates provider availability and resolves a channel through
  the catalog before starting, or atomically records one resolved video
  and a limited job. The worker serializes mutations across dashboard tabs.
- `start` requires a stable `channelId` and `options`. Use a unique opaque
  job ID per scan. Identical launches with the same ID return the existing
  job. Conflicting options fail. The immutable snapshot includes `provider`,
  ordered `preferredLanguages`, `refreshCompleted`, optional
  `requestedLanguage`, `allowFallback`, positive unique-video `limit`
  and selective `refreshVideoIds`. Selective and full refresh are mutually
  exclusive. Discovery commits verified metadata, inventory and the cursor
  together. Overlapping pages refresh metadata for known IDs. Only new IDs
  count against the limit. A truncated page or unvisited continuation marks
  the job limited. Reaching the exact end of the last page is exhaustive.
- `pause` and `cancel` revoke the active claim and return it to pending in
  the status transaction. A result committed first survives. A later write
  fails ownership checks. The worker aborts its own in-flight request.
  Discovery checks the stored reservation before each catalog call so
  cancellation by another runner also stops subsequent requests.
  `resume` restarts a paused job after operator action. Correct access,
  consent, configuration or quota problems first. A stored cooldown still
  applies. Pausing during catalog backoff preserves the attempt count.
  Resuming after all three attempts failed starts a new retry budget.
  For an invalid pagination token, use the store's
  `restartDiscovery` on the paused checkpoint before resuming.
- `retry` with `videoId` requeues a settled unsuccessful item before job
  closure. It cannot reset a scheduled automatic retry. For a finished or
  cancelled job include a fresh `newJobId` to retry just one available
  unsuccessful video in a separate limited job. A fresh channel scan
  recovers remaining inventory, rediscovers live or unavailable entries and
  includes new uploads. Prior jobs and shared tracks remain stored.
- `progress` reports one count per item status, the unique total,
  discovery completeness, limited scope, job status, fallback count,
  next retry deadline and last operational error. Each snapshot uses one
  read transaction. `finished` means no scheduled or pending work.
  `allSuccessful` also requires exhaustive discovery and every item completed.

## Reuse and recovery

For each available video, apply the existing language selector to complete
tracks from the selected source whose cues fit the current video duration
when known. This ranks the actual stored language,
translation and caption type with the current video language and job policy.
Preferences are ranking hints. A strict language request can exclude a
track. A fallback records the actual language on the job item. If complete
tracks exist but none qualify, report `needs_review` and require explicit
refresh. Reuse verifies the track revision and validates the serialized
document against current metadata. It stores the key and backfills missing
[canonical hashes](storage.md#hashes-and-local-export) without changing cues
or incrementing the precise revision. Only a new acquisition creates a completion receipt. Refresh
uses the same validation, atomic checkpoint and precise revisions as an
initial save. A canonical validation failure on reuse, acquisition or
refresh marks just that item `needs_review` with code `malformed` and
preserves the previous complete track. Other eligible videos continue.

Startup, installation, commands and one-shot alarms drive
recovery. The worker arms a recovery alarm before work and replaces it with
the next due time or clears it when idle. A separate command alarm protects
new work against a simultaneous idle wake. Alarm delivery may be delayed.
Deadlines are epoch milliseconds in IndexedDB. A Web Lock prevents overlap
within a live browser while an abort unwinds. The global reservation and
item lease default to 60 seconds. The runner renews both before calling
the caption adapter. The deadline per acquisition or discovery page defaults
to 40 seconds and accepts integer values from 1 to 59,999 milliseconds.
The runner extends the lease duration as needed to cover the deadline,
one second of abort grace and five seconds for the storage transaction.
Expired claims cannot commit pages, transcripts or retry outcomes. If the
clock jumps past the deadline, a provider restriction still pauses the job
while the same reservation generation remains current and unrevoked. This
also applies when expiry prevents the timeout itself from being recorded.
After abort, the runner allows up to one more second for the adapter to report
an HTTP restriction before settling the step. The coordinator holds the
Web Lock through adapter cleanup or until the worker terminates. After the
grace period, a late catalog or caption restriction can replace the same
step's timeout, even on the third attempt. The job pauses until explicit
resume, the video returns to pending and the timeout no longer counts
against the retry budget. This also applies without a Retry-After header.
After cancellation, operator pause and resume, or a newer reservation,
a late failure can only extend the shared cooldown. Late successes are
discarded. A stalled adapter can block further acquisitions for the lifetime
of that worker. No transaction waits for external I/O.

Only settled transient or timeout outcomes spend the three-attempt budget.
Retries wait one then two seconds, or longer for Retry-After. Cooldowns
apply across jobs for the same provider or catalog, including after a
restart. Exhaustion marks a video failed or pauses discovery at the last
committed cursor. Authorization, consent, quota, throttling and explicit
provider restrictions pause immediately. Catalog-level restricted, live
and unavailable entries stay visible without blocking eligible videos.
When pages overlap, the runner updates unattempted catalog items with the
latest availability in the page transaction. A newly available video
becomes pending. Explicit retries and prior acquisition results survive.
Missing captions, unavailable languages and malformed or ambiguous tracks
require explicit action. A storage failure rolls back the checkpoint and
pauses when storage is writable. The fallback pause stores any known
cooldown in the same transaction. After a worker disappears, an expired
reservation is reclaimable on the next wake.

## Recovery limits

- If the worker terminates while reading an HTTP 429 response body, before
  the runner commits the restriction, the status and Retry-After header
  held in memory can be lost. A restart can then retry too early.
- Production uses one Manifest V3 coordinator. A second runner can cancel
  a job and fence its writes, but it cannot abort the first runner's local
  request. An adapter already listing caption tracks may still start the
  subsequent download. The cancelled job cannot accept that result.

## Directory export

Select a run and choose **Export folder**. A new local directory contains
`youtube/<channel-id>/<date>_<video-id>.md` and a root `coverage.json`.
Each completed item selects its default track. The optional other-tracks
checkbox includes additional stored variants for these videos using the
renderer’s track-specific suffix. Shared tracks and metadata are the current
stored versions, not a historical copy. Single and directory downloads
check the primary selection against the same track used for rendering.
If the current video belongs to another channel, every requested track
for that video is rejected as `selection_changed` before rendering. The
directory export continues with the remaining videos.
Compatible content updates are included. Changed, missing and invalid
defaults count as `needs_review` in the inventory and report totals. Requested valid
alternates are still exported when the default fails validation. They never
count toward exported videos. The inventory is frozen at export start.
Pause first for a quiet snapshot.

The report lists discovery scope, filters, per-state counts, every inventory
row, rejected selections and exported paths, IDs and hashes. Settled excludes
pending, running and scheduled retries. Unresolved counts videos without an
exported default. Discovery covers the returned uploads playlist only.
Complete coverage requires a finished job, exhaustive discovery, an exported
default for every video and no rejected documents. Even after the last item
commits, coverage remains partial until the scheduler finishes the job.
Ten is a cap. A scan reaching the actual end can still be exhaustive.

Files are written sequentially with one rendered document in memory plus
inventory and report metadata proportional to entry count. No ZIP library,
network or automatic export is involved. Invalid selections are reported and
skipped. A collision, storage conflict or write failure aborts the export.
The report is written last. Discard interrupted directories with no valid
report and retry in a fresh directory. Single downloads use browser filename
handling, which may append a suffix if a file already exists.

## How to test (happy path)

Manual acceptance is **PENDING**. Use only synthetic data. No sign-in, API key or automated tests are needed.

1. Use Node.js 24.22.3 and npm 11.19.1, a fresh desktop Chrome profile on macOS and an empty local folder. From a separate checkout of this branch run `npm ci`, then `npx vite build --mode jobs-demo && npx vite build --config vite.content.config.ts`. Expect a demo in `dist/`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select `dist/`. Click **Extensions → Tube Corpus**. Expect **Synthetic demo** and no collections.
3. Enter `@synthetic` in **Channel URL, handle or ID**, keep **Preferred languages, in order** at `fr, en` and check **Test first 10 videos**. Expect **Start** to be available.
4. Click **Start**. Expect three unique videos, `DEMOVID0001` through `DEMOVID0003`.
5. As soon as they appear, click **Pause** within eight seconds. Reload the dashboard tab and click **Refresh**. Expect the same three videos and `paused`.
6. Click **Resume**. Expect simulated `auth_required` on the second video. Click **Resume** again without signing in. Expect `finished`, **Partial coverage**, two completed and one unresolved.
7. Click **Retry** on `DEMOVID0003`. Expect one completion in **Limited run**. Click **Rescan for new videos**. Expect **Complete coverage**, six completed, three marked `reused` and new IDs `DEMOVID0004` through `DEMOVID0006`.
8. Click **Download Markdown** on `DEMOVID0001`. Expect `2026-09-15_DEMOVID0001.md`.
9. Click **Export folder**, choose the empty folder and grant write access. Keep the tab open. Expect a new `tube-corpus-…` directory and six documents.
10. Check six distinct files under `youtube/UCSYNTHETIC0000000000001/`. The first must match the single download byte for byte, including YAML and `(0:00) Life insurance is the naïve saver's favorite` followed by a backslash. At the root expect `coverage.json` with `discoveryComplete: true`, `exportedDocuments: 6`, `unresolved: 0` and `partial: false`.
11. Pass only if the checkpoint survived, retry succeeded, three results were reused and all six files reconcile with the report. Remove the extension at `chrome://extensions`, discard the test profile and test exports, then run `npm run build`. Expect the normal production build in `dist/`.
