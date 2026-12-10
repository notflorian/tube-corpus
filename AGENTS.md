# AGENTS.md

## Mission

Build and maintain a reliable, local-first Chrome extension that collects
timestamped YouTube channel transcripts with complete video metadata and
exports them as Markdown.

```text
YouTube channel -> video catalog -> persistent job queue
                -> authorized transcript acquisition -> IndexedDB -> Markdown
```

The extension uses the user's existing Chrome session, including YouTube Premium
when available. It must not require a backend, an AI service, or disclosure of
Google credentials. Preserve the distinction between a browser session,
YouTube Data API authorization, and permission to acquire captions.

## Start every task

Before changing code or documentation:

1. Read this file, `README.md`, and any existing relevant architecture or
   development documentation.
2. Inspect the repository, tests, current branch, and working-tree status.
3. Treat implemented code, tests, and explicit data contracts as more
   authoritative than prose that conflicts with them; flag inconsistencies.
4. Keep the requested scope narrow and preserve unrelated user changes.
5. Run checks proportional to the change and inspect the final diff.

### Start a new feature or bugfix

Before implementation, prepare a dedicated branch from updated `main`:

```bash
git checkout main && git pull --ff-only && git switch -c codex/issue-<number>-<short-description>
```

- Replace the placeholders with the actual issue number and a concise English
  kebab-case description. If no issue number is available, use
  `codex/<short-description>`; never invent an issue number.
- Check `git status --short` and the current branch first. Preserve local work;
  do not automatically stash, discard, or commit changes to run this sequence.
  If local changes or another worktree prevent safe preparation, report the
  blocker before making implementation changes.
- Continue an existing feature or bugfix on its existing branch. Do not restart
  this sequence for follow-up messages on the same task. An explicit user
  instruction to use another base or branch takes precedence.
- Stop if checkout, pull, or branch creation fails. Do not reset a diverged
  `main`, overwrite an existing branch, or proceed from a stale base.
- Verify the new branch is checked out before editing. Use `git switch -c`
  rather than `git branch -c`, which copies a branch without checking it out.

## Repository map

The repository is at its initial stage. The following is the intended layout,
not a claim that these files already exist. Introduce components only when
required by a feature, and keep this map aligned with the implementation.

```text
tube-corpus/
├── AGENTS.md
├── README.md
├── manifest.json
├── package.json
├── vite.config.ts
├── src/
│   ├── background/
│   ├── content/
│   ├── dashboard/
│   ├── domain/
│   ├── providers/
│   ├── storage/
│   ├── jobs/
│   └── export/
├── tests/
│   ├── fixtures/
│   ├── unit/
│   └── e2e/
└── docs/
```

Do not add new top-level structure without a clear architectural reason.

## Technical baseline

- Chrome Manifest V3, TypeScript in strict mode, Vite.
- IndexedDB for durable local state; use a small abstraction such as Dexie if
  justified.
- Vitest for unit and integration tests; Playwright for browser-level tests.
- Native Chrome APIs and minimal extension permissions.
- YouTube Data API v3 for channel discovery and public video metadata.
- Markdown UTF-8 exports, ISO 8601 publication dates, millisecond cue offsets.

These are the planned foundations. Follow the actual package manifest and
lockfile when available; do not invent installed versions or commands.

Code, identifiers, comments, filenames, logs, API fields, documentation, and
commit messages must be in English. GitHub issues, pull requests, comments,
replies, and code reviews must also be in English, regardless of the language
used by the user.

Prefer small typed functions, deterministic transformations, explicit error
types, dependency injection at external boundaries, and focused modules.
Avoid unnecessary abstractions, dependencies, speculative features, and
duplicated parsing or formatting logic.

Never mention issue numbers in comments or docstrings. Describe the enduring
behavior, constraint, or rationale directly.

## Architectural boundaries

### Catalog and metadata

The catalog provider resolves a channel to its stable channel ID, enumerates
its uploads with complete pagination, and retrieves video metadata in batches.
Use the documented YouTube Data API, not invented endpoints.

- Deduplicate by video ID, never by title or URL spelling.
- Preserve channel ID, channel name, video ID, canonical URL, title, publication
  date, complete description, and duration when provided.
- Distinguish publication date from upload or playlist insertion date. Do not
  fabricate missing metadata.
- Include discoverable, accessible regular videos, Shorts, and archived live
  streams; explicitly account for unavailable items and ongoing live streams.
- Do not report an interrupted catalog scan as complete.

### Transcript acquisition and normalization

Keep acquisition adapters separate from catalog discovery, job orchestration,
persistence, and Markdown rendering. Use a typed provider contract.

Support only authorized acquisition methods: the official captions API with
the required permissions, local imports of authorized transcript files, and
the normal visible transcript panel when its use is permitted. Do not assume
YouTube Premium grants caption-editing or bulk-download rights.

- Treat YouTube's undocumented interfaces and DOM structure as unstable.
  Do not depend on stolen or extracted session tokens, spoofed clients,
  CAPTCHA circumvention, or access-control bypasses.
- Verify video identity before accepting transcript data, including after
  asynchronous navigation.
- Preserve text, cue order, start offsets in milliseconds, end offsets when
  available, source, actual language, and manual/automatic/unknown track kind.
- Prefer the original language and manual captions at equal language priority;
  keep explicit user language preferences and disclose any fallback.
- Never silently truncate, translate, summarize, invent, or rewrite transcript
  text. Never synthesize unknown end offsets.
- Distinguish absent captions, unavailable videos, restrictions, transient
  failures, incomplete results, and uncertain metadata. A silent ending is
  not by itself proof of an incomplete transcript.
- Use an independent implementation; do not copy third-party extension code,
  branding, assets, or paid-feature mechanisms without appropriate rights.

### Durable jobs and storage

Store job state, video metadata, transcript variants, checkpoints, and error
states durably in IndexedDB using stable keys and versioned schemas.

- Persist each validated result and its completion checkpoint atomically.
- A terminated Manifest V3 service worker, closed extension page, or restarted
  browser must not lose completed work.
- Start with sequential acquisition. Bound timeouts and retries; pause on
  authentication failures, rate limits, or explicit access restrictions.
  Respect documented quotas and Retry-After when provided.
- Support pause, resume, selective retry, and incremental discovery without
  downloading completed transcripts again unless explicitly requested.
- Use leases or equivalent coordination to prevent concurrent duplicate work.
- Distinguish completed jobs from fully successful jobs. Every discovered
  video must have a traceable status; unresolved items must be visible.
- Do not use the service worker's in-memory globals as the source of truth.

### Markdown export

The export layer consumes normalized, persisted data; it must not access
YouTube or authentication state.

- Follow the [canonical Markdown specification](docs/transcript-markdown-format.md)
  for file paths, UTF-8 encoding, YAML metadata, document structure, text
  normalization, and content hashing.
- Produce one canonical document per video and selected transcript track.
  Treat channel archives and consolidated bundles as separate, noncanonical
  outputs. Order videos within bundles by publication date, with video ID as a
  deterministic tie-breaker.
- Start each transcript line with a parenthesized `M:SS` or `H:MM:SS`
  timestamp. Append one literal backslash to each cue line except the last
  for a Markdown hard break. Keep timestamp links out of canonical transcript
  lines and preserve full cue precision in storage.
- Preserve source text according to the specification, safely escape Markdown
  syntax, and neutralize active HTML.
- Identify partial exports and include a report of skipped, pending, or failed
  videos. Never silently omit or truncate a transcript.
- For large exports, support explicit volume splitting or streaming rather
  than silently applying size limits.

## Authentication and secrets

Use the existing authenticated Chrome session. Google sign-in and MFA must
remain normal, user-controlled browser actions. Never request, intercept,
export, or store Google passwords, MFA values, session cookies, or bearer
tokens in application data.

YouTube Data API credentials and any necessary OAuth tokens must remain
separate from the browser session and be scoped to the minimum required
permissions. Never embed production secrets in extension bundles or commit
them to Git.

- Request only the Chrome permissions and host access necessary for the
  implemented features; do not request broad site or cookie access.
- Never commit or log credentials, OAuth material, signed caption URLs,
  session identifiers, private video details, or raw authenticated responses.
- Keep transcripts and metadata local by default. Do not add telemetry,
  remote processing, or external content transfers without explicit approval.
- Use synthetic or appropriately authorized, sanitized test fixtures.
  Never save live authenticated payloads to repository files and then
  attempt to redact them.
- If sign-in expires or an access restriction is encountered, pause and
  report the issue; do not try to evade it.

## Operational invariants

- The application is local-first and must not require a server.
- Authentication state is never part of exports or diagnostic logs.
- Persistent data survives extension and browser restarts.
- Every successful transcript is tied to the correct video and actual
  caption language.
- An interrupted or failed run cannot destroy the last valid result.
- A channel's membership or display name is not proof of video identity.
- Chrome Web Store publication, changes to live account permissions, and
  real large-scale acquisition are explicit operator actions.
- Follow YouTube's applicable terms, rights-holder permissions, documented
  API constraints, and the user's authorized scope.

## Testing

Normal tests must be credential-free, deterministic, and must not contact
YouTube, Google sign-in, or other external services. Mock provider boundaries,
Chrome APIs, network requests, and time where appropriate. Use synthetic
fixtures for catalog pagination, caption formats, and transcript-panel DOM.

Cover at least:

- Multi-page catalog discovery and stable video-ID deduplication.
- Metadata completeness, publication dates, and inaccessible videos.
- Manual and automatic captions, language selection, unicode, long videos,
  malformed timestamps, and incomplete transcript detection.
- Navigation races, rate limits, authentication loss, and bounded retries.
- Browser or service-worker restart, duplicate job launches, transaction
  failure, and incremental updates.
- Deterministic per-video and track Markdown output, canonical metadata and
  hashes, parenthesized timestamps, literal hard breaks, full descriptions and
  cues, large exports, and explicit partial-export reports. Verify that
  canonical transcript lines contain no timestamp links.

Once scripts are defined in `package.json`, run the relevant local gate
(typically lint, typecheck, tests, build, and browser-level tests). Use the
repository's actual package manager and documented command names. Do not
claim a check passed if it was not run. Keep CI credential-free and make
live tests opt-in, bounded, and explicitly authorized.

Before finishing, inspect `git diff`, search changed files for secrets or
private data, and verify documentation links.

## Git discipline

- Preserve unrelated work and do not rewrite user changes.
- Prefer one coherent commit per change.
- Do not commit, push, open a pull request, tag, or publish a release unless the
  user explicitly asks.
- Never weaken validation or security controls merely to make a check pass.
- Report files changed, commands and results, assumptions, and remaining
  operational or release blockers.
