# tube-corpus

Tube Corpus is a local-first Manifest V3 extension for Chromium-based desktop
browsers. It collects timestamped YouTube transcripts with video metadata
and exports them as Markdown. The
current build opens a dashboard with a manual session preflight and a
synthetic transcript proof, plus single-track acquisition from authorized files or
an explicitly configured Google OAuth client. The internal
[Markdown export API](docs/storage.md#hashes-and-local-export) validates one
persisted video and selected track at a time. Try the
[offline example](docs/development.md#inspect-a-canonical-export).
Dashboard downloads and channel packaging are not included. A visible transcript-panel
adapter runs against synthetic pages only. Its live use stays disabled until
an operator authorizes and validates it.

**Browser target.** Chromium is the target platform. Brave on macOS is the
reference browser for local use and live validation. Load the unpacked build
at `brave://extensions` in the profile that holds your YouTube session.
Automated browser tests use Playwright Chromium.

## Documentation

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
