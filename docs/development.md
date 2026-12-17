# Development and local installation

## Install and verify

Reproduce CI with Node.js 24.22.3 and its bundled npm 11.19.1.
Check both with `node -v` and `npm -v`. The toolchain also supports Node.js
22.13 or newer within the 22.x line and Node.js 26 or newer. Use Google
Chrome on macOS to load the unpacked extension. Playwright uses its own
Chromium installation for automated tests.

```sh
npm ci
npx playwright install chromium
npm run lint
npm run typecheck
npm test
npm run build
npm run test:browser
```

`npm run build` writes the unpacked extension to `dist/`.
`npm run test:browser` builds and loads that extension in a fresh Chromium
profile. The tests use synthetic fixtures and require no Google login or
YouTube access.

For installation alone run `npm ci` and `npm run build`. CI uses
`npx playwright install --with-deps chromium` and relies on the build inside
`npm run test:browser`. Browser tests build demo workers in temporary profiles.
For a passing run download the **tube-corpus-…** artifact from Actions,
extract it locally and load the directory containing `manifest.json`.
Keep it at a stable path. Never load a ZIP directly or mix demo and production
profiles. The [offline demonstration](jobs.md#how-to-test-happy-path) uses a
separate build and replaces that checkout's `dist/`.

## Test the catalog with synthetic data

Use Node.js 24 LTS and npm from the repository root. The test harness
supplies its own synthetic key, intercepts every API request, and creates a
fresh database for each case.

1. Run `npm ci`. Expect the dependencies from the lockfile to install.
2. Run `npm test -- tests/unit/catalog-discovery.test.ts -t 'retains 123 unique videos'`.
   The fixture resolves `@synthetic` and returns three pages. Expect one
   passing test, 123 unique entries, two deferred live items, two unavailable
   entries, and a complete revision 3 with a null continuation.
3. Run `npm test -- tests/unit/catalog-discovery.test.ts -t 'resumes from the committed cursor'`.
   The fixture interrupts the scan after 50 entries. Expect one passing test
   and a resumed scan that requests `page-2` and `page-3` and completes
   with 123 entries after reopening the database.
4. Run `npm test -- tests/unit/catalog-discovery.test.ts -t 'imports an explicit Shorts URL'`.
   Expect one passing test that imports
   `https://www.youtube.com/shorts/CATALOG0002` and stores
   `https://www.youtube.com/watch?v=CATALOG0002` without requesting uploads.

Success means all three selected tests pass, including the checkpoint and
stored URL assertions. The tests discard their in-memory databases on exit.
See [catalog discovery](catalog.md) for the application integration contract.

## Load in Chrome

Brave on macOS is the reference for local use and future live checks.
Follow the same procedure with `brave://extensions` in Brave.

1. In Chrome on macOS, open `chrome://extensions` in the profile where you
   want to install the extension.
2. Enable **Developer mode**, choose **Load unpacked**, and select the
   repository's `dist/` directory.
3. Open **Extensions** in the Chrome toolbar and click **Tube Corpus**.
   The dashboard opens as a regular tab and stays open when you switch tabs.
4. After rebuilding, use **Reload** on the extension card at
   `chrome://extensions`, then reopen the dashboard.

The dashboard opens without a backend, API key, or Google sign-in. The
manifest registers a content script for YouTube pages. It reports the video
identity from the current URL in response to an internal extension message.
The transcript-panel reader runs against synthetic pages, and the
dedicated-tab model uses mocked Chrome APIs in tests.
`npm run build` bundles the content script in a separate pass because content
scripts cannot load shared modules.

## Confirm a session and run the proof

To confirm your actual session, use YouTube in the same Chrome profile.
If needed, sign in and complete MFA yourself through Google's normal
browser flow. Check your Premium membership in YouTube's account settings,
then select the corresponding state in the dashboard. The dashboard records
your report for that open page and starts unverified when reopened. The browser
handles authentication and the extension performs no automated Premium check.

| Preflight state | Operator action |
| --- | --- |
| Unverified session | Check the account in YouTube. For synthetic testing, select the confirmed state to exercise the success path. |
| User-confirmed session | Run the synthetic transcript proof. |
| Sign-in required | Sign in through YouTube and reassess the session. |
| Restricted access | Stop and resolve the restriction through YouTube before reassessing. |

Run the bundled proof from the dashboard. It reads a synthetic transcript
panel and checks the panel's video ID against an independently supplied
expected video ID. A successful result displays the video ID, actual caption
language, and cue text with millisecond offsets. Missing end offsets stay
`null`. Identity mismatches, invalid offsets, and empty transcripts produce
an explicit failure. The synthetic result validates the local proof path.

## Acquisition feasibility

| Path | Feasibility and authorization |
| --- | --- |
| Official captions API | Applicable to videos where the operator has permission to edit captions. Download requires the documented OAuth scope and caption-edit permission. The API authorization is separate from the browser session and Premium subscription. [Google captions download reference](https://developers.google.com/youtube/data/reference/rest/v3/captions/download) |
| Local import | Feasible for authorized caption files obtained by the operator. The local adapter binds the file to an independently selected video ID and declared track information. See [caption providers](captions.md). |
| Visible YouTube transcript panel | A candidate for individually authorized use, implemented as a gated adapter. Live feasibility depends on validating video identity through navigation, detecting restrictions, and reliably determining caption language and completeness from visible information. Bounded observations are recorded below. The adapter stays disabled. See the [transcript-panel adapter](transcript-panel.md). |

Static inspection of the supplied Copy Youtube Transcript 1.7.4 archive
showed that it uses an MV3 worker and content scripts. It reads visible
transcript segment elements and observes in-page navigation. It also has
separate undocumented player and transcript network paths and inspects
signed caption requests. Tube Corpus uses an independently implemented
synthetic panel to exercise the visible-data boundary.

## Recovery and local data

- Use the [batch controls](../README.md#collect-and-export). **Refresh**
  rereads progress. To reacquire, check **Refresh completed tracks on Start**
  before starting a new job. **Cancel** ends a job and preserves committed
  results. **Resume** applies to paused work. For a fresh scan after closure
  use **Rescan for new videos**.
- A restricted [metadata key](catalog.md#local-configuration) consumes the
  project's API quota, including pagination and rescans. Monitor usage in
  Google Cloud. On authorization or quota failure stop, check restrictions
  and available quota, and respect the retry deadline. After worker eviction
  reselect all authorized files and reenter the key, **Apply inputs**, then
  **Resume**. Check exact `VIDEO_ID.json` names, IDs, language tags, cue
  offsets and completeness against the [JSON contract](captions.md#file-contracts).
  Use **Retry** for eligible rows. A language fallback must be explicitly
  allowed when requesting a particular language.
- The extension has no backend or telemetry. Batch metadata requests go to
  Google. [Optional single-track OAuth](captions.md#optional-official-provider-verification)
  needs local manifest configuration and caption edit rights. Its in-memory
  results do not populate batch jobs. Premium grants neither API access nor
  caption rights. Coverage is limited to discoverable items and permitted inputs.
- IndexedDB in the extension profile retains metadata, cues, jobs and errors
  across restarts. On storage failure free disk space, reopen and inspect
  progress before retrying. Export before upgrades, keep the same profile,
  path and extension ID and reload in place. Rebuilds replace local manifest
  edits. Removing the extension deletes its local database. There is no
  batch restore from Markdown. Separately delete any input files and downloads
  you no longer need and revoke unused grants in your Google account.
- If the folder picker is unavailable, use desktop Chrome or download
  individually. Check write permission and space. A missing or unreadable
  report means the archive may be interrupted. Retry in a fresh folder.
  See [coverage and alternate tracks](jobs.md#directory-export).

## MVP validation

| Scope | Status | Evidence or limitation |
| --- | --- | --- |
| Synthetic integration | PASS | `tests/unit/mvp.test.ts` covers paginated imports, restart, reuse, partial coverage, archive bytes and incomplete refresh. |
| Canonical and load fixtures | PASS | `markdown.test.ts` independently checks three golden hashes. `job-runner.test.ts` resumes at 37 of 100. `collection.test.ts` checks 1,000 files on disk. |
| Native picker | PENDING | [Manual demonstration](jobs.md#how-to-test-happy-path). Playwright substitutes browser storage. |
| Live acquisition | **NOT RUN** | No consent for live testing. No live success or failure established. Live DOM remains disabled. |

For a future authorized operator only, record PASS, FAIL or NOT RUN per
case and note missing evidence without saving private payloads.

1. Obtain explicit consent and verify rights for up to ten varied accessible
   cases if available (regular, Short, replay, long, different languages).
   Manually confirm the browser session and Premium if relevant. Complete
   any sign-in and MFA yourself. Identify the permitted method for each case,
   authorized JSON or separately configured single-track OAuth.
2. Compare ID, canonical URL, channel, title, publication date, duration and
   full description with the authorized source. For each track compare
   early, middle and late cue text and offsets, actual language, caption
   kind and translation flag. Check completeness against an independent
   authorized source. Samples or a silent ending alone cannot establish it.
3. PASS requires agreement and confirmed completeness. Record mismatches as
   FAIL and unverified cases as NOT RUN with the reason. Stop on authentication
   failure, restrictions or rate limits. Respect retry deadlines and do not
   enable the live panel. No result implies universal third-party access.

## Live and batch validation

**Transcript-panel feasibility gate — disabled, validation incomplete.**
Live validation of the shipped build was **NOT RUN**. The observations
below came from separate local validation builds.
Those builds sometimes recorded indirect language and caption-type
estimates as track metadata. The current provider records such estimates
as diagnostic hints. Confirmation of the active track requires direct
panel evidence, such as a cue language tag or an active track label.

On 2026-12-13 the operator authorized one video for a local personal corpus.
A separate local validation build in Chrome timed out with the original
selectors. After recognizing the expanded segment view, repeated reads agreed
on all cue texts and start times. The independent reference had different
segmentation and wording. Agreement across reads cannot establish full
source fidelity.

The panel lacked a language tag and active track label. The visible player
offered two automatic tracks. An initial comparison used a local reference.
A later bounded run removed the reference input entirely. The reader waited
for the CC menu to render and combined its choices with consistent language
evidence across the cue text. The inferred language and type matched the
reference-assisted result, with identical cues and offsets. The first
synchronous attempt returned unknown metadata before the menu rendered.
This is one observation, not an accuracy estimate. No private payloads or
video identifiers are included here.

A follow-up in Chrome covered three additional authorized regular videos.
One returned `no_captions`. The English transcript matched the only English
standard choice among four tracks. The French transcript matched both
standard and automatic French choices. The experimental build recorded
estimates of `en/manual` and `fr/unknown` with `inferred_track`. All 499 and
139 displayed segments respectively matched the extracted text and start
times in order.
These comparisons cannot independently prove the active track or detect
cues omitted from the visible panel.

Three further foreground comparisons in Chrome on the same French video
suggested `fr/automatic`, recorded at the time with `inferred_track`. At
three native jumps the checked automatic caption ended on the first word
of the selected cue.
None of these runs confirmed standard samples at those points. Direct
inspection showed overlapping wording on the two choices. All three runs
preserved all 139 displayed texts and offsets and restored the paused
position and CC off. This is timing evidence with no independent track ID.

A later bounded Chrome run covered 15 authorized regular videos, including
the three follow-up cases above. One had no captions. The other 14 yielded
3,548 cues matching the rendered text and timestamps. The last row was
visible after scrolling each panel. Two interviews initially produced
`und/unknown` because both menus included `English (United States)
(auto-generated)`. Recognizing that alternative in a separate validation
build produced a `fr/automatic` estimate on both (564 and 563 cues). No
independent reference was available for these videos.

In Chrome, navigation to the channel returned `identity_mismatch`, a full
video change returned `transient`, and early tab closure returned `cancelled`.
Sign-in, restriction and rate-limit barriers were exercised synthetically.
**Google Chrome Premium-session test — NOT RUN.** These historical Chrome observations are separate from Brave validation. Active-track confirmation, independent
completeness checks and live access barriers remain unverified. The remaining
[feasibility checks](transcript-panel.md#feasibility-gate) and a reviewed
source change connecting the collector and watch-page reader are required
before activation.

A future bounded test requires explicit operator authorization for one
video and the intended transcript use, an authenticated Chrome profile, and
permission to access and acquire the transcript. The operator should open
the normal visible transcript panel. Check the video identity before and
after reading any cues, verify the actual track language and representative
timestamps, and report absent captions, incomplete results, or restricted
access explicitly. Stop on sign-in prompts or access restrictions.

Before enabling batch DOM acquisition, establish authorization for the
proposed scope under the applicable terms and rights and demonstrate that
the visible-panel method reliably detects navigation races, incomplete
results, sign-in requirements, restrictions, and rate limits. Record the
feasibility decision and confirm the batch can pause on access failures.

## Inspect a canonical export

Manual acceptance is pending. Use Node.js 24 LTS and npm at the repository root. No browser, account or YouTube access is needed.

1. Run `npm ci`. Expect a successful installation from the lockfile.
2. Run the following command. The demo saves the synthetic French video `EXAMPLE0001` in an in-memory IndexedDB database and calls `CorpusStore.exportMarkdown` twice, with a fresh extraction between exports.

   ```sh
   node --input-type=module -e "import { runnerImport } from 'vite'; await runnerImport('./tests/fixtures/export-demo.ts')"
   ```

3. Inspect the first document. Expect `youtube/UC_EXAMPLE00000000000000/2026-09-15_EXAMPLE0001.md`, `youtube:EXAMPLE0001`, the title `Comprendre l'assurance-vie` and the three French cues at `(0:00)`, `(0:01)` and `(0:03)`. Only the first two lines end in a backslash. Compare with `tests/fixtures/canonical.md`.
4. Inspect the second document. Expect `extracted_at` to change from `2026-12-10T14:00:00Z` to `2026-12-11T09:00:00Z` and `extractor_version` from `1.0.0` to `1.0.1`. Success requires both documents to retain `updated_at: "2026-12-10T14:00:00Z"` and these three hashes.

   ```text
   metadata_hash    sha256:d12be099294aa44a39666832d4abd1b90e3546401eb8f8660ee4dc280ef1ef89
   transcript_hash  sha256:e9f2ea05768669fc416fbb7dee3428d795ee950fb9c2b5b603b22ab63355755c
   content_hash     sha256:cdd09fc256ee3a9d919fbddccf50f837bd7c9bd79a0c32cd27e133e6c7458e8a
   ```

5. The process exits and discards the synthetic database. No export files or browser data need cleanup.
