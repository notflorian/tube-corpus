# Sequential channel jobs

The worker processes one catalog page or one video per event. Build with
Node.js 24 LTS and reload the unpacked extension after upgrading. The only
new permission is `alarms`. IndexedDB upgrades automatically to
[schema 2](storage.md#migrations). Keep a separate profile for synthetic data.

## Entry points

`JobRunner` takes a store, an optional [catalog](catalog.md), and a map of
[caption providers](captions.md#selection-and-runner-integration) keyed by
transcript source. It accepts a clock and a timeout for testing. The normal
worker wires the YouTube Data API catalog and authorized JSON local imports.
Its private integration function `configureJobs(apiKey, filesByVideoId)`
accepts an in-memory key and a map object of video IDs to authorized JSON
file text. Supply these through trusted worker code. Keep credentials out
of messages, console history, builds and persistent storage. Eviction loses
those inputs. If needed, supply them again and explicitly resume after an
`invalid_configuration` or `auth_required` pause. An empty file map pauses
the job as `auth_required`, because the worker lost its inputs. A non-empty
map that lacks a video settles only that video as `needs_review` with the
code `local_input_missing`. The job continues with later videos and can
finish. Supply the file later and use `retry` for that video. No OAuth grant, live
panel, file picker or batch interface is added. Inject other authorized
adapters through the typed provider map. An absent adapter pauses as
`disabled`. There is no provider switching.

Only the extension dashboard can send `chrome.runtime.sendMessage` commands
with `type: 'jobs'`, an `action` and a `jobId`. The response is a progress
snapshot or a safe error code. The optional `wake` action needs no ID and
requests one scheduler step.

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

Startup, installation, extension action, commands and one-shot alarms drive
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

## How to test (happy path)

Manual validation is pending. Use only the synthetic build below.

1. From a clean checkout with Node.js 24 LTS and npm, run `npm ci`, then `npx vite build --mode jobs-demo && npx vite build --config vite.content.config.ts`. Expect an unpacked synthetic extension in `dist/`. No credentials or YouTube traffic are needed.
2. In a fresh Brave profile open `brave://extensions`, enable **Developer mode**, click **Load unpacked** and select `dist/`. Click **Extensions → Tube Corpus**. In the dashboard open **DevTools → Console** and define the following helper. Expect `undefined`.

   ```js
   const job = (action, jobId = 'first') => chrome.runtime.sendMessage({type:'jobs',action,jobId,channelId:'UCSYNTHETIC0000000000001',options:{provider:'synthetic',preferredLanguages:[],refreshCompleted:false}})
   ```

3. Run `await job('start')`, then repeat `await job('progress')` until `auth_required`. The synthetic channel has `DEMOVID0001` through `DEMOVID0003`. Expect one completed and two pending after a simulated authorization interruption on the second video. Do not sign in.
4. Close the dashboard, quit and restart Brave in the same profile. Reopen **Extensions → Tube Corpus**, open **DevTools → Console** and define the same `const job` again. `await job('progress')` should show the same checkpoint. Run `await job('resume')` and repeat `await job('progress')` until `finished` with three completed.
5. Run `await job('start','second')`, then repeat `await job('progress','second')` until `finished` with six completed and `allSuccessful: true`. Under **DevTools → Application → IndexedDB → tube-corpus → jobItems**, click **Refresh**. Success means `first` has one attempt for `DEMOVID0001` and only `DEMOVID0004` through `DEMOVID0006` have a non-null `completion` receipt in `second`.
6. Remove Tube Corpus from `brave://extensions`, discard the test profile and run `npm run build` to restore the normal build.
