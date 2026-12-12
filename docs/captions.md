# Acquire one authorized caption track

The extension page **Acquire one caption track** accepts an independently
selected video ID. Local JSON imports need no account, Google API access,
or session confirmation. The official provider requires a separate OAuth
grant and permission to edit the video's captions. Both return their result
to the caller in memory. Closing the page discards the displayed result.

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
An optional originalLanguage identifies the known original language. A
complete declaration means the operator has verified the file represents
the entire authorized track. JSON cues require text, integer startMs and
integer or null endMs. Plain JSON and SRT text retains literal entities by
default. Set textEncoding to `html` for entity-encoded source text.
WebVTT text is entity encoded. Each format uses the same NFC and whitespace
normalization. Cues retain their order, including repeated text, overlapping
intervals and equal start times.

The timed-text parsers support UTF-8 BOM, multiline text and common line
endings. Use plain SRT text and WebVTT cue text or a supported voice label.
SRT dialogue may quote a time range with other text on the same line. A
whole SRT text line made only of two timestamp-like values around `-->`, such
as `3:15 --> 3:20`, optionally followed by SRT `X1`/`X2`/`Y1`/`Y2`
coordinates, is treated as a possibly malformed cue boundary, so the
file is rejected rather than merging two cues.
WebVTT files may also declare `Kind: captions` or `Kind: subtitles` and carry a `Language:` header,
positioning cue settings (vertical, line, position, size, align, region) and
class, italic, bold, underline and karaoke timestamp tags. A `Language:`
header must match the canonical language of the declared or listed track.
The parser decodes WebVTT entities within each text token and removes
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
  "permissions": ["identity"],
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
expired authorization requires a fresh operator decision. A restriction on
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
standard track. Human authorship is unverified. Forced, draft, nonserving
and explicitly alternate commentary or descriptive audio tracks are
ineligible for a complete transcript. Google does not expose whether an uploaded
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
tracks, followed by unknown tracks. An exact tag breaks a remaining tie, and
the stable track key breaks ties in ordinal order. The result reports the selection reason,
actual language and any fallback. Unknown language, unknown type and an
explicit-language fallback also generate storage-compatible quality flags.

| Outcome | Future runner action |
| --- | --- |
| success | Persist the validated track and completion checkpoint atomically under the current lease. |
| no_captions, language_unavailable, unavailable | Record the corresponding item status. A new language policy requires operator action. |
| auth_required, consent_refused, restricted | Pause and surface the authorization or rights decision. Resume only after operator action and honor any returned retryAfterMs. |
| rate_limited, quota_exhausted | Pause and honor the returned retryAfterMs when present. |
| transient, timeout | Record a retryable failure and apply the runner's bounded backoff. |
| cancelled | Release the lease and preserve existing results. |
| malformed, identity_mismatch, incomplete, ambiguous | Mark needs_review and preserve the last valid track. |

The provider performs no storage writes, retries, source switching, scheduling
or Markdown rendering. Provider errors carry classified outcomes, excluding
response bodies, authorization material and transport messages.
