# Development and local installation

## Install and verify

Use Node.js 24 LTS with its bundled npm. The toolchain also supports Node.js
22.13 or newer within the 22.x line and Node.js 26 or newer. Use Google
Chrome on macOS to load the unpacked extension. Playwright uses its own
Chromium installation for automated tests.

```sh
npm ci
npx playwright install chromium
npm run lint
npm run typecheck
npm test
npm run test:browser
npm run build
```

`npm run build` writes the unpacked extension to `dist/`.
`npm run test:browser` builds and loads that extension in a fresh Chromium
profile. The tests use synthetic fixtures and require no Google login or
YouTube access.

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

1. In Chrome on macOS, open `chrome://extensions` in the profile where you
   want to install the extension.
2. Enable **Developer mode**, choose **Load unpacked**, and select the
   repository's `dist/` directory.
3. Open **Extensions** in the Chrome toolbar and click **Tube Corpus**.
   The dashboard opens as a regular tab and stays open when you switch tabs.
4. After rebuilding, use **Reload** on the extension card at
   `chrome://extensions`, then reopen the dashboard.

The dashboard opens without a backend, API key, or Google sign-in. The
manifest registers a content script for YouTube watch pages. Its current
boundary is limited to reporting the video identity from the current URL in
response to an internal extension message.

## Confirm a session and run the proof

To confirm your actual session, use YouTube in the same Chrome profile.
If needed, sign in and complete MFA yourself through Google's normal
browser flow. Check your Premium membership in YouTube's account settings,
then select the corresponding state in the dashboard. The dashboard records
your report for that open page and starts unverified when reopened. Chrome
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
| Official captions API | Applicable to videos where the operator has permission to edit captions. Download requires the documented OAuth scope and caption-edit permission. The API authorization is separate from the Chrome session and Premium subscription. [Google captions download reference](https://developers.google.com/youtube/data/reference/rest/v3/captions/download) |
| Local import | Feasible for authorized caption files obtained by the operator. The local adapter binds the file to an independently selected video ID and declared track information. See [caption providers](captions.md). |
| Visible YouTube transcript panel | A candidate for individually authorized use. Live feasibility depends on validating video identity through navigation, detecting restrictions, and reliably determining caption language and completeness from visible information. The current proof uses a synthetic panel. |

Static inspection of the supplied Copy Youtube Transcript 1.7.4 archive
showed that it uses an MV3 worker and content scripts. It reads visible
transcript segment elements and observes in-page navigation. It also has
separate undocumented player and transcript network paths and inspects
signed caption requests. Tube Corpus uses an independently implemented
synthetic panel to exercise the visible-data boundary.

## Live and batch validation

**Live Premium-session test — NOT RUN.** No specific video was authorized
for a bounded live test. The delivered build exercises the synthetic proof
and supports separately configured, single-video OAuth acquisition. Batch acquisition remains outside this proof.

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
