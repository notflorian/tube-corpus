# Acquire one authorized caption track

The extension page **Acquire one caption track** accepts an independently
selected video ID. Local JSON imports need no account, Google API access,
or session confirmation. The official provider requires a separate OAuth
grant and permission to edit the video's captions. Both return their result
to the caller in memory. Closing the page discards the displayed result.
The [visible transcript-panel adapter](transcript-panel.md) implements the
same provider contract; its live use is disabled by a feasibility gate.

## How to test (happy path)

Prerequisites are Node.js 24 LTS with npm, desktop Chrome, and a checkout of
this branch. Use the bundled synthetic file in a temporary Chrome profile.

1. From the repository root run `npm ci && npm run build`. Expect a successful
   build and an unpacked extension in `dist/`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**,
   and select `dist/`. Expect a **Tube Corpus** extension card.
3. Click **Extensions** in the toolbar, then **Tube Corpus**, then **Acquire one
   caption track**. Enter `EXAMPLE0001` in **Video ID**. Expect the **Authorized
   local file** controls to be available immediately.
4. In **JSON cue file**, select `tests/fixtures/authorized-captions.json`
   (shown below), then click **Import JSON**. Expect `status: success`, source
   `local_import`, video `EXAMPLE0001`, track `local.demo`, actual language `fr`,
   manual captions and `complete: true`. The two cues in order must be
   `3723456–3723900 ms` with `Alice : Café 42 !`, and `3723490–null ms`
   with `Encore.`. The overlap and unknown end are intentional.
5. Success means all identity, language, text and millisecond values match
   step 4. Close the tab and remove **Tube Corpus** from the temporary profile
   at `chrome://extensions`. Manual acceptance is pending requester confirmation.

```json
{
  "videoId": "EXAMPLE0001",
  "trackKey": "local.demo",
  "language": "fr",
  "captionType": "manual",
  "translated": false,
  "complete": true,
  "cues": [
    {"startMs": 3723456, "endMs": 3723900, "text": "Alice : Cafe\u0301\n  42 !"},
    {"startMs": 3723490, "endMs": null, "text": "Encore."}
  ]
}
```

## File contracts

Pass `{format: 'json', text}` to `LocalCaptionProvider` for the self-describing
document above. For SRT and WebVTT, supply `format: 'srt'` or `'vtt'`, file
text, and a separate `metadata` object containing the same declarations as
the example except `cues`. The page offers JSON. Integrators can supply all
three formats through the provider. Supply the actual video ID separately
to `acquire`. Use a key starting with `local.` and reuse it across revisions of one track.
Pass optional expectedTrackKey for independent verification. Duplicate JSON
members, unknown fields and fractional or exponent offset notation are rejected.

Declare videoId, trackKey, language (canonical BCP 47, including `und`),
captionType (manual, automatic, asr or unknown), translated and complete.
An optional originalLanguage identifies the known original language. It
must match a known catalog audio language, except that a bare primary tag
agrees with its variant, such as `en` and `en-US`, which is kept. A
complete declaration means the operator has verified the file represents
the entire authorized track. JSON cues require text, integer startMs and
integer or null endMs. Plain JSON and SRT text retains literal entities by
default. Set textEncoding to `html` for entity-encoded source text.
WebVTT text is entity encoded. Each format uses the same NFC and whitespace
normalization, where whitespace also includes NEL (U+0085). A WebVTT voice
label or voice text made only of whitespace is rejected as ambiguous. Cues
retain their order, including repeated text, overlapping intervals and equal
start times.

When the caller passes the video's known duration as `metadata.durationMs`,
both providers require every known cue start and end to lie within it,
inclusive, so a cue may end exactly at the duration. A cue outside it makes
the result malformed. An unknown duration or end imposes no bound, and
offsets are never rounded, truncated or synthesized. The Data API usually
reports durations in whole seconds, so a catalog duration shorter than the
media can reject a valid final cue for review.

The timed-text parsers support UTF-8 BOM, multiline text and common line
endings. A block made only of whitespace, between cues or at the end, is
ignored; other text without cue timing is malformed. Use plain SRT text and
WebVTT cue text or a supported voice label.
SRT dialogue may quote a time range with other text on the same line. A
whole SRT text line made only of two timestamp-like values around `-->`, such
as `3:15 --> 3:20`, optionally followed by SRT `X1`/`X2`/`Y1`/`Y2`
coordinates, is treated as a possibly malformed cue boundary, so the
file is rejected rather than merging two cues.
This boundary detection is a line-level heuristic and does not recognize
every malformed timing. A malformed timing line that uses other separators,
such as `00:00:02;000 --> 00:00:03,000`, and directly follows the previous
cue text without a blank line can still be read as dialogue. The two cues
then merge into one. Check that every SRT cue is separated by a blank line
and uses valid timing before declaring the file complete, or supply a
losslessly converted authorized JSON file.
WebVTT files may also declare `Kind: captions` or `Kind: subtitles` and carry a `Language:` header,
positioning cue settings (vertical, line, position, size, align, region) and
class, italic, bold, underline and karaoke timestamp tags. A `Language:`
header must match the canonical language of the declared or listed track.
Cue settings must follow the
[W3C WebVTT cue settings syntax](https://www.w3.org/TR/webvtt1/#cue-settings):
each setting appears at most once, percentages lie within 0–100%, line
numbers are integers, and the optional line and position alignment suffixes
and region identifiers are kept as written. Settings never change cue text or
timing. A settings list containing `-->` is malformed because it indicates a
merged cue boundary. Any other unknown, repeated or invalid setting, such as
`align:startBonjour`, requires review, since text may have been joined to it.
The parser decodes WebVTT character references within each text token by
the HTML rules, including numeric and legacy named references without a
trailing semicolon such as `caf&#233`, and removes
properly nested presentation tags while keeping the enclosed text and cue timing. A WebVTT
cue must end after it starts. Other headers such as X-TIMESTAMP-MAP, STYLE
and REGION blocks, ruby and language spans, SRT markup and SRT cue settings
require review. Supply a losslessly converted authorized JSON file when the
source uses features outside the supported subset.

## Optional official provider verification

Only perform this procedure after separate authorization for one identified
video. Use a Chrome profile and Google account with permission to edit its
captions. Enable YouTube Data API v3 in the chosen Google Cloud project.
Configure its OAuth consent screen and eligible test users. Create an OAuth
client of type **Chrome Extension** bound to the unpacked extension's ID.
Use a stable extension public key in the local manifest if the installation
must retain that ID on different machines. Record the ID shown on
`chrome://extensions` after adding the public key. Configure the OAuth client
for that ID. Chrome Identity handles the redirect and token cache.

After building, add these fields to the local `dist/manifest.json`, preserving
its existing fields. Replace the client ID with the public ID issued to this
extension. Reapply after rebuilding. Keep local settings outside Git.

```json
{
  "permissions": ["alarms", "identity"],
  "host_permissions": ["https://youtube.googleapis.com/*"],
  "oauth2": {
    "client_id": "YOUR_CHROME_EXTENSION_CLIENT_ID.apps.googleusercontent.com",
    "scopes": ["https://www.googleapis.com/auth/youtube.force-ssl"]
  }
}
```

Reload the extension, reopen **Acquire one caption track**, enter the
authorized video ID and click **Authorize with Google**. Review the scope
and account in Chrome's consent dialog. After consent, click **Download one
track** once. Check the returned video, track, actual caption language and
representative offsets against the authorized source. A refused consent or
expired authorization requires a fresh operator decision. Each request is
sent only while its token belongs to the current grant, and only the latest
operator decision applies. A late rejection of a token from an earlier grant
evicts that token without revoking a renewed grant. A silent token lookup
that reports a missing token or scope, a revoked or refused grant, required
interaction or a signed-out account invalidates the grant and returns
auth_required. Chrome reports these only as messages whose wording varies, so
any other lookup failure, such as a lost connection, keeps the grant and
returns transient without sending a request; a later attempt resumes without
a new consent. A restriction on
download requires caption edit permission on that particular video. Close the tab and
revoke the test grant through your Google account when finished.

The provider uses the documented edit-capable scope for an ordinary video
editor. A catalog API key, browser sign-in or Premium membership supplies
no caption edit permission. One authorized listing costs 50 units. A selected
track download costs an additional 200. The provider requests WebVTT for the
selected caption ID and omits the translation parameter. A successful response
contains caption bytes. The serving, non-draft track and fully consumed,
validated download supply completeness evidence. A gap after the last cue
has no bearing on completeness. The stable storage key prefixes a SHA-256 digest of the opaque caption ID
with `youtube:`. The provider maps standard tracks to manual, ASR to asr,
and unrecognized kinds to unknown. Here manual identifies a publisher-supplied
standard track. Human authorship is unverified. Forced, draft, failed
and explicitly alternate commentary or descriptive audio tracks are
ineligible for a complete transcript. A syncing track keeps its selection
priority but is not ready. When it is the selected track, the provider
returns `incomplete` without downloading rather than a less preferred
serving track. At otherwise equal priority a serving track precedes a
syncing one. A listed track without a language
counts as `und`. A track whose explicit language label is not a known BCP 47
tag, such as `sgn` or `x-foo`, is left out of selection once its identity,
types and status validate. A list whose every label is unusable is malformed.
Structural, type, status and identity errors on any listed track still block
the whole list. Google does not expose whether an uploaded
track was previously translated by its author.

References: [caption resource](https://developers.google.com/youtube/v3/docs/captions),
[list](https://developers.google.com/youtube/v3/docs/captions/list),
[download](https://developers.google.com/youtube/v3/docs/captions/download),
[Chrome Identity](https://developer.chrome.com/docs/extensions/reference/api/identity),
[extension OAuth setup](https://developer.chrome.com/docs/extensions/how-to/integrate/oauth).

## Selection and runner integration

Pass the catalog video, language policy and an AbortSignal to the chosen
provider's `acquire` method. An explicit requestedLanguage gets an exact match
first, then a primary-subtag match. Set allowFallback to true to proceed
when the requested language is unavailable. Subsequent priorities are the
known original audio language, ordered preferredLanguages (default fr, en),
and an available nontranslated track. Only the explicit request ranks an
exact tag ahead of a regional variant. In the original-language and preference
tiers every variant of the primary language has equal priority, and the
original-language tier ignores translated tracks. Within a tier, nontranslated
tracks precede translated ones, then manual tracks precede automatic/ASR
tracks, followed by unknown tracks. A ready track precedes a pending one
before an exact tag breaks a remaining tie, and
the stable track key breaks ties in ordinal order. The result reports the selection reason,
actual language and any fallback. Unknown language, unknown type and an
explicit-language fallback also generate storage-compatible quality flags.

| Outcome | Runner action |
| --- | --- |
| success | Persist the validated track and completion checkpoint atomically under the current lease. |
| no_captions, language_unavailable, unavailable | Record the corresponding item status. A new language policy requires operator action. |
| auth_required, consent_refused, restricted | Pause and surface the authorization or rights decision. Resume only after operator action and honor any returned retryAfterMs. |
| rate_limited, quota_exhausted | Pause and honor the returned retryAfterMs when present. |
| transient, timeout | Record a retryable failure and apply the runner's bounded backoff. |
| cancelled | Release the lease and preserve existing results. |
| malformed, identity_mismatch, incomplete, ambiguous | Mark needs_review and preserve the last valid track. |
| local_input_missing | Mark needs_review for that video only, without an automatic retry. Supplying the file and retrying the video recovers it. |
| disabled | Pause and surface the provider's feasibility gate. The provider contacted no source; only a reviewed operator decision enables it. |

A success reports its evidence: `authorized_import` for a local file,
`serving_track_download` for the official API, and `visible_panel_read` for
the [visible transcript panel](transcript-panel.md).

The official provider reads `Retry-After` as non-negative integer seconds or
as an HTTP-date in the IMF-fixdate, RFC 850 or asctime form. Dates are
interpreted as UTC, a delay beyond the safe integer range is capped, and an
unrecognized value yields no retryAfterMs. A well-formed value applies to
every error response, whatever its classified outcome, such as an `incomplete`
download that could not be converted or an `ambiguous` missing download, and
to an incomplete 202, 206 or `Content-Range` response. For a 200, the delay
starts at header receipt and applies if reading or validating the body fails
or the result is incomplete, including a syncing track or a download without
cues. The delay also applies, replayed as `transient`, when a deadline or a
cancellation interrupts the acquisition after a 200 arrives and before its body
has been read and processed, while the interrupted acquisition itself reports
`timeout` or `cancelled`. A valid listing's delay does not apply to the following download.

The HTTP-date check is limited to the shape of each form and calendar
validity. It does not verify that the
day name is valid or matches the date, so a value such as
`Qzz, 01 Jan 2025 00:00:00 GMT` still sets a cooldown until that date.

Each response's `Retry-After` cooldown is kept in memory for the lifetime
of the provider instance, which is one extension page. While any lasts, the
provider returns a recorded outcome with the longest remaining retryAfterMs
before any token lookup or request for any video, even after a rejected token
was evicted. An active authorization, rate-limit or quota pause applies to
every video, whatever other outcome a longer cooldown recorded. Other
outcomes, such as `unavailable`, `restricted` or `incomplete`, describe
only the video whose listing or download received them; another video
receives `transient`. For HTTP errors, the provider records the cooldown
from the status line before cancellation or a deadline is honored, so
an interrupted acquisition keeps it; when the error body is never read, the
replayed outcome is the status-line classification; otherwise the body's
classification replaces it. An error body that stalls
until the deadline is cancelled, and the acquisition reports that
classification with its retryAfterMs instead of `timeout`. Reloading or reopening the
caption page starts a new provider without the previous cooldown, so wait
for the reported retryAfterMs before retrying. The [job runner](jobs.md)
persists the deadline in the scheduler store to share a durable cooldown
across extension pages. On cancellation or timeout it also reads the
provider's `cooldownUntil` epoch timestamp, so an interrupted body read
preserves the original deadline even after an operator pause and restart.
Cooldown deadlines are computed and compared with the
injected wall clock (`Date.now` by default), so a wall-clock correction during
a cooldown can shorten or lengthen the remaining delay.

Each official acquisition has a deadline of `timeoutMs` (30 seconds by
default) measured on a monotonic clock (`performance.now` by default), which
wall-clock corrections do not affect. The provider checks it before each
request, after it consumes a successful response and before decoding or
parsing it, while it processes a response, before it reports a download without cues as
`incomplete` and before it reports success, so
an expired acquisition returns `timeout` even when processing delayed the
timer. Once the deadline has passed or the acquisition is cancelled, a
decoding, parsing or validation failure of a successful response, including
a malformed or ambiguous outcome, reports `timeout` or `cancelled` instead.
An error response keeps its HTTP classification and any retryAfterMs.
Large files are processed in batches that yield to the event loop, which
lets a deadline or a cancellation interrupt them. Local imports also
yield between batches and return `cancelled` when the signal aborts, including
while a file without cues is parsed.

The provider performs no storage writes, retries, source switching, scheduling
or Markdown rendering. Provider errors carry classified outcomes, excluding
response bodies, authorization material and transport messages.
