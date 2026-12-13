# tube-corpus

Tube Corpus is a local-first Chrome extension for collecting timestamped
YouTube transcripts with video metadata and exporting them as Markdown. The
current build opens a dashboard with a manual session preflight and a
synthetic transcript proof, plus single-track acquisition from authorized files or
an explicitly configured Google OAuth client.

## Documentation

- [Development and local installation](docs/development.md) covers building,
  testing, loading the Chrome extension, and running the transcript proof.
- [YouTube transcript Markdown format](docs/transcript-markdown-format.md)
  defines the canonical per-video export format, metadata, timestamps, and
  validation rules.
- [Source records and durable storage](docs/storage.md) describes the domain
  records, IndexedDB schema, transactional guarantees, and lease contract.
- [YouTube catalog discovery](docs/catalog.md) covers supported inputs, local
  API key configuration, durable pagination, and known coverage limits.
- [Authorized caption providers](docs/captions.md) covers local imports, OAuth setup,
  track selection and a credential-free walkthrough.
