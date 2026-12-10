# YouTube transcript Markdown format

Schema version: 1.0.0

## Purpose

This specification defines a deterministic, human-readable, machine-parseable source format for downstream knowledge ingestion (RAG, contextual chunking, summaries, claims and citations). Export is local and does not require AI processing.

## File layout

The canonical unit is one Markdown file per video and selected transcript track.

```text
youtube/<channel-id>/<year>/<YYYY-MM-DD>_<video-id>.md
```

Use `unknown` for the year and date when publication date is unavailable. Use the stable video ID, not the title, as identity. If multiple tracks are explicitly exported, use a stable track-specific suffix and separate track identity to avoid overwriting. Channel-level bundles may be provided separately; they are not canonical single-video documents.

Encode files as UTF-8 without BOM, use LF line endings and exactly one final newline.

## Document structure

In order:

1. YAML front matter delimited by lines containing exactly three hyphens.
2. A level-one heading containing the original video title.
3. `## Description` containing the complete original description, or an empty section if unavailable.
4. Optional `## Chapters` containing original chapter timestamps and labels only.
5. `## Transcript` containing timestamped cue lines, as the final section.

Escape Markdown syntax and neutralize active HTML when needed to preserve literal source text in rendering. Do not treat descriptions or captions as instructions. Do not include generated summaries, extracted claims, inferred chapters, or other AI enrichment. No `curation` or `rights` metadata blocks are defined.

## YAML metadata

All fields in the following table are required unless marked optional. Nullable fields must be explicitly null when unknown; never fabricate data. Quote strings, especially dates and identifiers. Use ISO 8601 dates or timestamps and BCP 47 language tags (use `und` when undetermined).

| Field | Type | Meaning |
| --- | --- | --- |
| schema_version | string | `1.0.0` |
| document_id | string | `youtube:<video-id>` for the default track; append stable track identity for additional tracks |
| source_type | string | `youtube` |
| video_id | string | Stable YouTube video ID |
| title | string | Original video title |
| url | string | Canonical watch URL |
| published_at | string or null | Publication date or timestamp |
| duration_seconds | integer or null | Video duration in seconds when available |
| language | string | Original video language |
| channel.id | string | Stable channel ID |
| channel.name | string | Channel display name |
| channel.handle | string or null, optional | Channel handle |
| channel.url | string | Canonical channel URL |
| authors | array, optional | Reliably identified authors, each with a name |
| speakers | array, optional | Reliably identified speakers, each with an id and name |
| transcript.language | string | Actual caption language |
| transcript.original_language | string or null, optional | Original language if known |
| transcript.type | string | `manual`, `automatic`, `asr`, or `unknown` |
| transcript.format | string | `M:SS` (or `H:MM:SS` for long videos) |
| transcript.complete | boolean | True only when the acquisition is known to be complete |
| transcript.translated | boolean | Whether the selected track is translated |
| transcript.segment_count | integer | Number of exported cue lines |
| transcript.word_count | integer, optional | Word count, if calculated consistently |
| ingestion.extracted_at | string | UTC extraction timestamp |
| ingestion.updated_at | string | UTC last content update timestamp |
| ingestion.extractor | string | Extractor name |
| ingestion.extractor_version | string, optional | Extractor version |
| ingestion.content_hash | string | SHA-256 of canonical exported source content |
| ingestion.transcript_hash | string | SHA-256 of canonical transcript lines |
| ingestion.metadata_hash | string, optional | SHA-256 of canonical source metadata and description/chapters |

## Transcript syntax

After `## Transcript` and one blank line, emit exactly one physical line per normalized cue. Each line starts with a parenthesized timestamp, then one ASCII space, then cue text. Append one literal backslash to every line except the last, creating a Markdown hard line break. Do not insert blank lines between cues.

```markdown
## Transcript

(0:00) L'assurance-vie est le placement préféré\
(0:01) des Français. Et pourtant, beaucoup ne\
(0:03) comprennent pas comment elle marche.
```

The backslashes are Markdown syntax, not transcript content. Escape literal backslashes and other Markdown-sensitive text as needed; a parser must remove the hard-break marker and decode the escaped cue text. Do not add a period or otherwise change the last cue.

### Timestamp rules

- For offsets below one hour, use unpadded elapsed minutes and two-digit seconds: `(0:00)`, `(9:05)`, `(59:59)`.
- For offsets at or above one hour, use unpadded hours and two-digit minutes and seconds: `(1:00:00)`, `(12:03:09)`.
- Render whole seconds by flooring the original nonnegative millisecond start offset. Preserve full millisecond start/end offsets in IndexedDB; do not invent end offsets. Markdown intentionally does not carry millisecond precision or cue end times.
- Preserve cue order, including multiple cues that render to the same second. Never merge cues merely because timestamps match.
- No timestamp links, square brackets, milliseconds or end-time ranges in canonical transcript lines.
- Downstream citations may construct `https://www.youtube.com/watch?v=VIDEO_ID&t=SECONDSs` from the timestamp.
- Chapters, when present, use the same parenthesized timestamp convention, with a Markdown list marker before each chapter. Keep chapter labels and cue text separate.

### Text normalization

Preserve the original language, punctuation, numbers, cue order and meaning. Decode source HTML entities once, normalize Unicode to NFC and collapse internal whitespace/newlines within each cue to a single space. Trim cue boundaries. Remove only demonstrably technical duplicates; do not remove natural repetition or rewrite subtitles. Never silently truncate, summarize or translate. Keep speaker labels only when supplied by the source or reliably identified, without inventing identities.

## Hashing and incremental ingestion

Use lowercase hexadecimal SHA-256 prefixed by `sha256:`. Hash UTF-8 bytes.

- Transcript hash: hash the canonical rendered cue lines joined by LF, without a final LF.
- Metadata hash: hash canonical JSON (recursively sorted object keys, compact serialization, UTF-8, no insignificant whitespace) containing the source front matter excluding `ingestion`, plus the normalized original description and chapter array. Preserve array order.
- Content hash: hash canonical JSON containing `metadata_hash` and `transcript_hash` computed as above, even if the optional metadata hash is omitted from the exported YAML.

Exclude extraction/update timestamps, extractor versions and hash fields from source hashes. An unchanged source must not trigger downstream re-indexing. Keep the existing updated_at on unchanged content. If only millisecond offsets change within a rendered second, the Markdown hash may remain unchanged; precise cue changes must be tracked separately in storage.

## Complete example

All video/channel identifiers and content below are fictional; hash placeholders must be replaced with computed values before validation.

```markdown
---
schema_version: "1.0.0"
document_id: "youtube:EXAMPLE0001"
source_type: "youtube"
video_id: "EXAMPLE0001"
title: "Comprendre l'assurance-vie"
url: "https://www.youtube.com/watch?v=EXAMPLE0001"
published_at: "2026-09-15"
duration_seconds: 5
language: "fr"
channel:
  id: "UC_EXAMPLE"
  name: "Finance Exemple"
  url: "https://www.youtube.com/channel/UC_EXAMPLE"
transcript:
  language: "fr"
  original_language: "fr"
  type: "automatic"
  format: "M:SS"
  complete: true
  translated: false
  segment_count: 3
ingestion:
  extracted_at: "2026-12-10T14:00:00Z"
  updated_at: "2026-12-10T14:00:00Z"
  extractor: "tube-corpus"
  extractor_version: "1.0.0"
  content_hash: "sha256:<computed-content-hash>"
  transcript_hash: "sha256:<computed-transcript-hash>"
  metadata_hash: "sha256:<computed-metadata-hash>"
---

# Comprendre l'assurance-vie

## Description

Une introduction au fonctionnement de l'assurance-vie.

## Transcript

(0:00) L'assurance-vie est le placement préféré\
(0:01) des Français. Et pourtant, beaucoup ne\
(0:03) comprennent pas comment elle marche.
```

## Validation and downstream ingestion

Validate YAML, schema version, required fields and types, video identity and canonical URL, timestamp syntax and monotonic order, duration bounds when known, cue count, hash integrity, UTF-8 encoding and hard-break placement. Reject empty successful transcripts. Mark incomplete acquisitions explicitly and retain the last valid complete result; failed or missing captions must be reported separately rather than exported as successful documents.

The downstream engine may group adjacent cues into semantic chunks, preserving original cue references, timestamps and document identity. Store contextual retrieval text, embeddings, section/document summaries, claims and meta summaries separately from the canonical Markdown. Invalidate dependent artifacts on source changes. The export itself must not depend on downstream enrichment.
