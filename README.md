# tube-corpus

Tube Corpus is a local-first Manifest V3 extension for Chromium-based desktop
browsers. It collects timestamped YouTube transcripts with video metadata
and exports them as [canonical Markdown](docs/transcript-markdown-format.md).

## Collect and export

1. [Build and load the extension](docs/development.md#load-in-chrome) with
   Node.js 24.22.3 and npm 11.19.1, `npm ci` and `npm run build`. Reload the unpacked extension
   after upgrading. No new dependency, manifest permission or schema upgrade
   is required. To try everything offline use the
   [synthetic walkthrough](docs/jobs.md#how-to-test-happy-path) in a fresh profile.
2. Open **Extensions → Tube Corpus**. For production batches select authorized
   [JSON files](docs/captions.md#how-to-test-happy-path), one per video named
   `VIDEO_ID.json`, and enter a restricted [Data API key](docs/catalog.md#local-configuration)
   for metadata. Click **Apply inputs**. Only import files you have the right
   to use. Manual sign-in and Premium grant no caption permissions. [OAuth setup](docs/captions.md#optional-official-provider-verification)
   and caption editing rights are required for API downloads in **Acquire one caption track**.
   The live transcript panel remains disabled.
3. Enter a channel URL, handle or ID, or provide a single watch, Shorts or
   live URL to override the channel. Set ordered language hints, an optional
   requested language and fallback, and optionally limit discovery to ten
   unique videos. Click **Start**. Uploads, Shorts and replays are included.
   **Refresh completed tracks on Start** explicitly requests reacquisition.
4. Use **Pause**, **Resume**, **Cancel** or **Refresh**. Reopening reads progress.
   If the worker loses configuration, reapply inputs and resume. A missing
   file in a nonempty selection affects just its video. Supply the corrected
   set and click **Retry** on that row. A closed run gets a separate limited
   retry. **Collection history** preserves previous runs. After closure,
   **Rescan for new videos** scans the full channel using the same language
   policy and reuses compatible results without downloading them again.
5. **Download Markdown** saves a selected video. **Export folder** asks for
   local write access in a desktop Chromium browser with the File System
   Access API. Choose a local, unsynced folder. Keep the tab open. The
   [directory archive and report](docs/jobs.md#directory-export) reflect
   the selected run. Finished processing can still mean partial coverage.

**Browser target.** Chromium is the target platform. Brave on macOS is the
reference browser for local use and live validation. Load the unpacked build
at `brave://extensions` in the profile that holds your YouTube session.
Automated browser tests use Playwright Chromium.

## Documentation

- [Build artifacts and MVP validation](docs/development.md#mvp-validation)
  separates offline evidence from optional live checks.
- [Recovery and local data](docs/development.md#recovery-and-local-data)
  covers troubleshooting, upgrades and removal.

- [Development and local installation](docs/development.md) covers building,
  testing, loading the extension in Brave, and running the transcript proof.
- [YouTube transcript Markdown format](docs/transcript-markdown-format.md)
  defines the canonical per-video export format, metadata, timestamps, and
  validation rules.
- [Source records and durable storage](docs/storage.md) describes the domain
  records, IndexedDB schema, transactional guarantees, and lease contract.
- [Sequential channel jobs](docs/jobs.md) covers recovery, incremental scans,
  selective retries and the synthetic worker walkthrough.
- [YouTube catalog discovery](docs/catalog.md) covers supported inputs, local
  API key configuration, durable pagination, and known coverage limits.
- [Authorized caption providers](docs/captions.md) covers local imports, OAuth setup,
  track selection and a credential-free walkthrough.
- [Visible transcript-panel adapter](docs/transcript-panel.md) covers the
  feasibility gate, collection tab, message protocol, completion evidence and
  a synthetic walkthrough.
