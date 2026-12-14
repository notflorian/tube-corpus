# Visible transcript-panel adapter

The adapter models acquisition through the ordinary visible transcript panel
using detached synthetic pages. It implements the same `CaptionProvider`
contract as the [authorized caption providers](captions.md).

**Live acquisition is disabled. Live validation of the shipped build was
NOT RUN.** The automated checks use synthetic documents and mocked Chrome
APIs. Earlier observations come from separate local builds exercised on
authorized videos in Brave on macOS, the reference browser for Chromium.
See the [bounded observations](development.md#live-and-batch-validation).

## Feasibility gate

`transcriptPanelGate` in `src/providers/transcript-panel-gate.ts` is a
frozen source constant, currently `{ live: 'disabled', reason:
'live_validation_incomplete' }`. No runtime setting, message, storage value or
page action can change it. While it is disabled:

- `TranscriptPanelProvider` returns `{ status: 'disabled' }` for a collector
  marked `live: true` before calling it. The dedicated-tab model also
  checks the gate before using its injected APIs.
- The shipped YouTube content script handles only video identity requests.
  Transcript read requests go unanswered.
- The dedicated-tab model is exercised with injected mock APIs in tests.
  The **Read a synthetic transcript panel** page uses `SyntheticPanelCollector`
  and a locally built `SyntheticWatchPage`.

Synthetic documents remain usable and never contact YouTube.

Enabling live acquisition requires all of the following, in order:

1. Explicit operator authorization for identified content and the intended
   transcript use under YouTube's terms and the rights holders' permissions.
   A signed-in session, a Premium subscription or this synthetic proof is not
   authorization.
2. A bounded live validation on one authorized video in an authenticated
   Brave profile on macOS. The operator signs in manually. The extension never
   automates sign-in. The validation must confirm that:
   - the fixture selectors and labels match the live page, and the control's
     target and panel-specific video provenance can be established there,
   - the reader announces itself in the collection tab,
   - the identity checks hold through navigation,
   - the panel's loading and continuation indicators reflect completeness,
     checked against an independent reference transcript,
   - the language and caption-type evidence is correct, and the displayed
     live track has a stable, verifiable identity across reads and refreshes,
   - sign-in, restriction and rate-limit pages are detected and stop the read.
3. A record of the decision, scope and evidence in
   [Development](development.md#live-and-batch-validation).
4. A reviewed source change that wires the collector and the watch-page
   reader, then sets the gate to `{ live: 'enabled', authorization,
   validation }` with references to both records. Changing the gate alone
   leaves the shipped watch-page script limited to video identity.

Batch use additionally requires the batch prerequisites in
[Development](development.md#live-and-batch-validation). Batch scheduling is
outside this adapter.

## Boundaries

| Module | Responsibility |
| --- | --- |
| `src/providers/transcript-panel.ts` | The provider. It enforces the gate, correlates requests, supersedes older acquisitions, applies the deadline, validates responses, applies the shared language policy and builds the track with the shared normalization. |
| `src/providers/panel-collection-tab.ts` | Dedicated-tab orchestration model exercised with injected mocks (background by default). |
| `src/content/panel-protocol.ts` | Message types and their runtime validators for both sides. |
| `src/content/transcript-panel-session.ts` | The reader: one session of waits and ordinary interactions, and its message listener. |
| `src/content/transcript-panel-dom.ts` | Synchronous interpretation of the page and panel (the layout contract below). |
| `src/dashboard/synthetic-watch-page.ts` | Synthetic watch pages, their simulated behavior, and the synthetic collector. |
| `panel.html`, `src/dashboard/panel-demo.ts` | The synthetic demonstration page. |

The provider performs no storage writes, retries, scheduling or Markdown
rendering. The planned runner behavior for these outcomes is described in
[Selection and runner integration](captions.md#selection-and-runner-integration).
Content scripts run as classic scripts, so `vite.content.config.ts` bundles
`content.js` as a standalone script in a second build pass. `npm run build`
runs both passes.

## Collection tab and messages

`ChromeCollectionTab` uses injected APIs to model a new tab at
`https://www.youtube.com/watch?v=<id>`, built from the validated video ID.
The model targets only that tab and never reads tab URLs. It waits for a
`{ type: 'transcript-panel.ready' }` announcement, which it accepts only from
this extension's content script in the top frame of that tab on a
`https://www.youtube.com/` page. It then sends one read request to frame 0
and attempts to close only its own tab on every outcome, including when
Chrome reports the tab ID after an interruption. Early announcements and
closures are correlated with the ID Chrome returns. If the owned tab
closed before the read was sent, the result is `cancelled` and no request
is sent. The collector tracks up to 64 tab IDs while creation is pending.
If that limit is exceeded and the owned ID was untracked, it returns
`transient` before sending a request. If a read was sent before
cancellation or timeout, it attempts to send a matching cancel message
first. A messaging failure leaves the typed outcome intact and the collector
still attempts to close the owned tab. A synchronous tab creation error
releases the listeners and returns `transient`. Tab removal is best effort.
The result can settle while removal is pending or if Chrome fails to close
the tab. The request carries only the
budget left after the tab loaded, so the reader's deadline ends before the
provider's and the reader can still report `incomplete`.

The protocol has four exact shapes. Any extra field makes a message invalid,
so a message cannot carry a URL, a fetch target or a script.

| Message | Fields |
| --- | --- |
| `transcript-panel.read` | `requestId` (UUID), `generation` (positive integer), `videoId`, `budgetMs` (1–120000) |
| `transcript-panel.cancel` | `requestId`, `generation`, `videoId` |
| `transcript-panel.ready` | none |
| `transcript-panel.result` | `requestId`, `generation`, `videoId`, `outcome` |

The reader accepts requests only when the sender has this extension's ID and
a page URL from the extension's own origin. Content scripts, other extensions
and web pages are ignored. A read request must have a higher generation than
every request the reader has already accepted. A newer request supersedes the
active session, which answers `cancelled`. The replacement spends its own
budget while waiting for the previous reader to finish cleanup. It can be
cancelled or superseded during that wait. A cancel request applies only when
its request ID, generation and video match the latest accepted session.

The provider accepts a result only when its `requestId`, `generation` and
`videoId` match the pending request exactly. It rejects anything else as
`malformed`. A `read` outcome must include the exact transcript fields
and a valid `syntheticTrackId`, as described under [Track metadata](#track-metadata).
Starting a new acquisition on the same provider supersedes the
running one, which reports `cancelled` and discards any late response.
If the previous collector's abort handler cancels the caller or starts a
newer acquisition, the superseding acquisition stops before collection.

## Reading sequence and identity

The reader verifies identity at every wake-up. DOM mutations,
`yt-navigate-start` and `popstate` events, input events in the owned panel,
and the resolution of a wait can wake the reader. At each wake-up it checks
that:

- the URL uses the `https://www.youtube.com` origin and the `/watch` path,
  with no username or password and one `v` parameter for the requested video;
- once confirmed, exactly one visible watch view (`ytd-watch-flexy`)
  remains present and its `video-id` names the same video;
- no navigation event occurred during the session;
- the signal has not been aborted;
- no access barrier is shown on a playback or transcript surface, including
  after opening the transcript panel. After clicking
  **More actions**, the reader also checks rendered notices in the linked
  legacy menu through the final checkpoint, even when the menu is outside
  the watch view. Notices in unrelated legacy menus are ignored.

The reader classifies playback errors together with rendered notices from the
visible watch view's direct children, player, direct children of modern
and legacy metadata, modern description and transcript section, plus the
linked legacy menu and owned panel. A comments sign-in prompt is outside
those surfaces. When the URL matches and the sole visible watch view has yet
to render its `video-id`, the reader can report a recognized access barrier
from that view. Interactions and cue reads require confirmed video identity.
Standalone playback errors are eligible. Playback errors
inside a legacy menu or transcript panel count only after the reader
establishes ownership of that surface.
Rate limits take precedence over explicit restrictions, then sign-in
prompts, then generic unavailability and ongoing live streams.

A disagreement between the URL and the rendered identity, competing
visible watch views, loss of a confirmed identity, or navigation ends the
read with `identity_mismatch`. Hidden watch views are ignored. The reader
uses the confirmed watch view to locate the metadata and the player.
It can use the legacy actions menu beside hidden modern metadata. A modern
entry can still render through a descendant with its own visible style.
Hidden transcript sections are skipped when locating the opener. The
description can be expanded before its transcript section becomes visible.
A transcript panel that is already open when the watch view renders is
rejected as `ambiguous`, because it may belong to another video. The
synthetic transcript control uses `aria-controls` to identify one existing
panel element. For that linked modern panel, the expanded state establishes
that it is open even while it loads, before any cue renders. The reader
reserves the document before clicking the control and waits for that exact
element to open. An unrelated panel opening first is ignored, including one
with the same layout. The opened target must carry
the fixture's `data-synthetic-video-id`, set by the source of the rendered
cues independently of the watch view and the request. The clicked opener
must stay attached to the confirmed watch view or its linked legacy menu
through the final checkpoint. Missing, duplicate or changed linkage and
missing or contradictory video evidence on an open panel yield `ambiguous`.
At every resolution, each linked target must be within the confirmed watch
view or be a standalone surface outside any watch view. Moving a target
into another view or nesting it in another surface invalidates the link
for cues, notices and cleanup.
This relationship and video marker are validated on synthetic pages only.
Equivalent evidence on YouTube remains unverified.

The linked panel supplies the cues, track labels, search state, loading and
continuation markers, notices, and controls used by the reader. Each legacy
menu and engagement panel has its own scope, as does a legacy renderer
carrying its own synthetic video or track identity. An unmarked legacy renderer
used as the body of a modern panel shares the modern panel's scope.
The same scope applies before opening the panel. Metadata, controls, notices
and loading indicators inside a different menu or panel do not inform the
opening decision. Player selection, controls and diagnostic caption evidence
are scoped to the confirmed watch view and its player.

If the session is interrupted just as its panel opens, cleanup can identify
and close it when the session still holds the reservation and the same watch
view, control linkage, panel visibility and video provenance agree. If the
opened target remains unverified at cleanup, subsequent reads in that document
return `ambiguous`. In-page navigation and closing a late panel do not clear
an unresolved reservation. A fresh document can accept a new read.

The session proceeds as follows:

1. Wait until the watch view renders the requested identity and its
   metadata.
2. Pause a playing video once if the player's play/pause control is visible,
   enabled and outside inert subtrees.
   The video is not resumed.
3. Reach the transcript control through ordinary clicks. In the modern
   layout, expand the description and click **Show transcript**. In the
   legacy layout, open **More actions** and choose the transcript item.
   The actions button in the confirmed watch metadata uses `aria-controls`
   to name one existing, closed menu element. The reader waits for content
   in that exact menu and rechecks the linkage throughout the read and before
   panel cleanup. Missing, duplicate or changed linkage and an already open
   target yield `ambiguous`. Only the linked menu can supply the legacy
   transcript item or establish absence.
   The reader treats a legacy menu or panel as open when it or an element
   within its scope is effectively visible. A visible descendant can make a
   CSS-hidden surface count as already open.
   The reader waits while visible loading indicators remain. The fixtures
   use the same bounded extraction for notices in the description, menu
   and panel. Rendered access barriers take precedence over loading and
   absence. Messages with no rendered text are ignored. Only a standalone
   supported absence notice establishes `no_captions`. The modern layout can
   show that notice inside the expanded description or in a visible transcript
   section without an expander. A description notice can also establish
   absence beside an empty nested transcript section. The reader checks
   rendered sections and controls across the confirmed watch view's
   metadata roots. An enabled supported control takes precedence over absence
   notices. Enabled transcript controls must resolve to the same panel.
   Enabled **More actions** buttons must resolve to the same legacy menu.
   The reader verifies the clicked actions button against its own metadata
   root. Competing targets yield `ambiguous` before the reader clicks a
   competing control. The same outcome applies when a direct opener and a
   legacy actions button are both actionable, since the closed menu cannot
   establish a shared transcript target. If an actionable modern opener
   appears while the legacy menu opens, the reader uses the enabled legacy
   item only when both controls resolve to the same panel. An actionable,
   linked modern opener also makes a legacy absence notice `ambiguous`.
   A visible modern control with a pending panel target keeps the legacy
   absence decision pending. A visible control with an unsupported label
   leaves a description-only absence notice uncertain.
   In a modern transcript section and in the linked legacy menu, an absence
   notice remains uncertain while a visible opener with an unsupported label
   declares a single target that either resolves to a transcript panel or has
   yet to render.
   After a wait the reader rechecks the current entry before clicking a
   control or accepting an absence message. It also confirms an absence
   message in the open panel after the wait resumes.
   The reader skips disabled and inert controls when an actionable candidate
   is available. If all supported controls stay disabled or inert, the
   reader returns `timeout` and leaves the document available for a retry.
   Missing controls and unsupported labels also remain pending.
4. Wait for the panel. Preserve the text and timestamp of every readable cue
   at its observed row position, including cues after a pending row. During
   general loading without a pending continuation, a hidden row retains its
   position as pending and can become readable again. Previously readable
   rows must match when the panel settles, whether they were hidden or
   removed temporarily. An active search immediately makes the read
   `incomplete`, including when an input event changes the search value
   before any cue renders.
   Record the active source's row count, including pending rows, when a
   continuation first appears and just before scrolling it. Use the highest
   row count already observed, including from the first ready snapshot, if
   the source temporarily detaches or shrinks. During general loading, a sole
   hidden cue list can supply row positions and pending markers. Cue text and
   timestamps must render before they can be read. If the cue source detaches
   during general loading, the reader retains the pending marker's identity,
   its row boundary, and the observed rows. The returning list must preserve
   those rows at their original positions.
   Once general panel loading clears, bring any visible continuation into
   view once per element. A spinner inside the continuation belongs to
   that continuation, which can still be brought into view to load more
   cues. General loading includes visible text or a visible descendant
   with a layout box inside a recognized indicator whose visibility is
   hidden. A visible SVG stroke can supply loading evidence when its geometry
   box has one zero dimension. For each marker, a readable cue must appear
   beyond the observed row count. The boundary comes from just before
   scrolling or from the first observation if the marker progresses on its
   own. Restoring detached rows or filling an existing row leaves the
   continuation pending.
   A marker in the active cue source or beside it in the linked panel
   remains pending when CSS hides it. The reader scrolls only visible
   markers in that panel's scope. An observed marker remains pending if
   it moves into a different surface nested inside the linked panel.
   Completion requires each marker to leave the panel and the contiguous
   readable rows to extend beyond the recorded row count before
   another continuation can be processed. A marker may disappear before its
   cues arrive.
   Simultaneous markers or a replacement before the first marker's cues
   arrive yield `incomplete`, since the panel uses one shared list. If new
   cues never arrive, the deadline yields `incomplete`.
5. Read the cues once completion is established (see below), and check the
   identity again.
6. For an unlabeled track, optionally inspect the dedicated player's
   settings and Subtitles/CC submenu. Menu waits are capped at two seconds.
   Settings, submenu items, track choices and cue jump controls must be
   visible, enabled and outside inert subtrees, with layout boxes when
   clicked. Only labels owned by that menu item can identify it.
   Labels in a nested menu item or a separate panel supply
   no diagnostic evidence. Hidden labels and caption text are ignored.
   The reader checks the panel for visible access barriers at each wake-up
   and before each player menu click or cue jump. Continuations observed
   during menu waits must satisfy the same cue growth requirement, even if
   their markers disappear before the menu settles. Only the foreground
   comparison below can temporarily select a track. The reader stops on
   a barrier and performs same-video cleanup.
7. Recheck the panel, video and track identity, cue text and offsets, and
   displayed track metadata before accepting the result. Retain any
   compatible evidence from the optional player inspection.
8. Use a visible, enabled close button owned by the exact linked panel,
   including on cancellation, if it is still open and the panel and watch
   view still name the same requested video.
   A replacement panel, lost linkage or navigation ends ownership. Check
   the identity, linkage and rendered access notices again after the close
   click before returning cues or confirming panel-level absence. If the
   linked panel stays open, verify that the cue snapshot or the visible
   absence evidence still holds. The reader delivers the response with
   navigation listeners still attached.

Waits use the wake-ups above and end on a decision or on the deadline.
The reader checks the request's monotonic `budgetMs` deadline during
synchronous inspection and before sending a transcript response. At the
deadline, it checks the URL and rendered identity before reporting a timeout
or an incomplete read. The provider bounds the whole acquisition, including tab
loading, at `timeoutMs` (60 seconds by default, at most 120) plus a five-second
response grace. It checks its own monotonic deadline when the collector
settles and before returning the result, even if the timer has yet to fire.

## Completion evidence

The reader reports a transcript only when all of the following hold:

- the clicked control opens its linked element, which independently names
  the requested video in the fixture;
- exactly one visible cue source is rendered and nonempty, and it contains
  every recognized visible cue;
- no rendered loading indicator (`tp-yt-paper-spinner[active]` or
  `[role="progressbar"]` or `yt-content-loading-renderer`) remains;
- no continuation element (`ytd-continuation-item-renderer`) is visible,
  and no hidden marker remains in the active cue source, beside it, or
  elsewhere within the panel after the reader has already observed it;
- the settled cue list preserves each observed readable row's text and
  timestamp at the same position, including duplicates and rows after a gap.
  The contiguous readable rows must extend beyond each continuation's
  recorded boundary;
- each recognized search field has an exactly empty value, including hidden
  fields, and every top-level cue in the visible source is visible;
- the identity checks pass before and after the read.

The adapter cannot establish the following:

- that the live panel always shows a loading or continuation indicator while
  cues are missing. Cues appended later without any indicator would go
  unnoticed. Comparing against a reference transcript is part of the live
  validation;
- that the panel lists every caption track. Only the displayed track is
  read. The adapter leaves the panel track selection alone and rejects
  explicit auto-translation evidence. The timing comparison below can
  temporarily change the player's CC selection for evidence about the
  displayed track;
- why a collection tab never announces its reader. A redirect to a page the
  content script does not run on, such as a consent or sign-in page outside
  `www.youtube.com`, ends as `timeout`, not as a detected barrier. The live
  validation must check these redirects. The future runner needs bounded
  backoff for retries.

The elapsed video time after the last cue does not establish completeness.
When the deadline passes during cue inspection, loading with visible cues,
or a pending continuation, the outcome is `incomplete`. A cue with a
missing or empty visible timestamp or empty visible text still counts as
rendering. Multiple visible timestamps or cue sources and visible cues
outside the selected source are `ambiguous`. A rendered cue nested inside
another cue is also `ambiguous`. Rows belong to their nearest recognized
cue list. A nested cue or duplicate list hidden by CSS is ignored when
none of its content renders. A descendant can override inherited
visibility and make the hidden structure ambiguous. Rendered
access barriers take precedence over search and loading. An active search
takes precedence over generic and absence messages. A search or hidden
top-level cue in the selected source prevents a complete result.
An explicit visible absence message yields `no_captions` only when there
are no visible cues and no loading indicator or continuation is pending.
Pending work can finish and clear the message. An absence message still
shown alongside cues after that work ends yields `ambiguous`.

The DOM reader and response validator allow up to 50,000 cues, 65,536
UTF-16 code units in a single cue, and 8 Mi code units across cue text.
These ceilings leave room for multi-hour transcripts while bounding
synchronous processing and message size. The reader also bounds raw panel
markup to 600,000 descendant nodes and 16 Mi text code units. A limit
violation returns `malformed` without truncating the transcript.

## Track metadata

In the expanded segment view, the reader takes text from the single
outermost `span[role="text"]` in each `transcript-segment-view-model`, outside
the displayed timestamp and its accessible label. Missing
or ambiguous text keeps the read pending until the deadline. Timestamp and
text elements belong to their nearest cue row in every layout.

A success has `evidence: 'visible_panel_read'` and a track with these values:

- `source`: `transcript_panel`; `extractor`: `youtube-transcript-panel`
  version `1`; `complete`: `true`; `sourceRevision`: `null`.
- `language`: the cue list's own language tag and any recognized language
  names (English, French and Spanish, in either supported interface language)
  in the rendered text and explicit accessible name of the unique rendered
  selected track option, or the direct footer label when there is no such
  option. Generic interface labels supply no language evidence. Compatible
  regional evidence can refine a base language tag.
  An active language label can refine `und` in any letter case. Missing
  evidence yields `und`. Conflicting names, tags or regions, multiple
  selections or an invalid tag yield `ambiguous`.
  Neither the interface language nor a list of player choices alone
  identifies the displayed track.
- `captionType`: an explicit auto-generated suffix in either compatible
  rendered text or the accessible name of the active label establishes
  `automatic`. An unmarked named track stays `unknown`.
- `translated`: `false`. An explicit English or French auto-translation
  label in the rendered text or accessible name of the footer or selected
  option ends the read as `ambiguous`, even when the cue language tag
  matches. Inactive alternatives do not affect that decision. A footer or
  selected option with `visibility: hidden` contributes no accessible name
  of its own. Descendant text can still provide evidence when it overrides
  inherited visibility. Subtrees marked `hidden` or skipped by CSS contribute
  no evidence.
- `trackKey`: `panel:<syntheticTrackId>`. The cue fixture assigns the
  identity through `data-synthetic-track-id` on the owned panel. IDs are
  1–122 ASCII characters, starting with a letter or digit and allowing
  letters, digits, dots, underscores, colons and hyphens thereafter. The
  prefixed key fits the [storage contract](storage.md#domain-records).
  Two distinct tracks can share a language, caption type and cue text.
  A refresh of a fixture track keeps its ID even when cue text changes.
  The reader checks the ID in the final snapshot. Missing or invalid
  evidence yields `malformed` at the reader or response boundary, and a
  changed valid ID yields `ambiguous`. This marker exists only in fixtures.
  Live acquisition requires separate evidence that the displayed track has
  a verifiable stable identity.
- Cues: displayed `M:SS` or `H:MM:SS` timestamps, converted to whole-second
  milliseconds. Arabic-Indic and Devanagari digits, directional marks and
  spaces around the timestamp or its colons are accepted. Spaces between
  digits make the timestamp `malformed`. `endMs` stays `null`, and the
  `second_resolution` quality flag records the precision.
- Text: the displayed text, decoded by the DOM, with the shared NFC and
  whitespace normalization. Cue text and timestamps both skip hidden
  subtrees under the CSS rules below. The reader uses computed display in
  connected documents and HTML defaults for blocks and native table cells
  in detached fixtures. Each visible `<br>` contributes one separator.
  Blocks and table cells that contribute visible text separate adjacent text
  when needed, even when only their descendants override hidden visibility.
  Empty elements and elements with no visible content add no separator.
  Separators count toward the cue text limits. Adjacent inline
  fragments remain contiguous, including across separate cue text elements.
  Visible whitespace and line boundaries between those elements are preserved.
  Each outermost matching cue text element contributes its rendered
  descendant text once, in source order. Equal start times and repetitions
  are kept. Section headers are not cues.

The shared language policy applies to the language established by the
panel, or to `und` when the panel has no usable language evidence. For
example, a request for English with fallback disabled returns
`language_unavailable` for an unlabeled track even if it carries an English
hint. The shared quality flags (`unknown_language`, `unknown_caption_type`,
`language_fallback`) are added as for other providers. A known video duration
bounds every start offset.

### Diagnostic hints for unlabeled tracks

Only when language and kind are both missing, the response may include
`trackOptions`, a nonempty list of distinct language and kind pairs such
as `en:standard` and `fr:automatic`. The visible CC menu must contain an
off control. The reader recognizes English, French and Spanish names in
English and French interfaces. Regional labels cover English (US and UK)
and French (Canada and France). For example, the reader recognizes
`English (United States) (auto-generated)` as an automatic English option.
Only active labels or cue tags establish a region.
The menu contributes the base language, so two regional choices with
the same base and kind count as duplicates. The reader checks the
advertised track count when present. Duplicate, unsupported or
auto-translated options prevent a hint. The protocol rejects raw labels,
direct manual claims and combinations with explicit metadata.

The provider splits at least 240 Unicode words into thirds. In **each**
third, the same language must have at least six distinct common function
words, account for at least 10% of words through those matches and have at
least five times the competing match count. The language must also occur
in the visible choices. No user preference, interface locale, external
service or reference file contributes to this test.

The provider records a matching choice as a `track_hint_<language>_<kind>`
quality flag for review. A unique matching automatic option suggests
`automatic`. A unique matching standard option suggests `manual`
(publisher-supplied, with no guarantee of human authorship). When both kinds
match, the hint uses `unknown` unless the foreground comparison below
supports the automatic option. Spanish is recognized as a menu alternative.
The text classifier supports English and French. Repeated bilingual phrases,
translations or an incomplete menu can mislead the heuristic. The actual
track stays `und` / `unknown`, and the hint has no effect on the track key or
language selection. Confirm the active track using direct panel evidence.

### Same-language timing comparison

Dedicated-tab tests can set `foreground: true` on the injected gate to model
opening the tab in front. A foreground tab can take focus. The comparison
requires a visible page.

The reader needs a visible modern panel, a loaded paused player with CC
off, and exactly one standard and one automatic choice in the same supported
language. It clicks up to five native cue positions in the first minute
and compares visible captions there. It checks the player clock, menu
labels and checked state. Each caption wait is bounded to 4.5 seconds.
The optional player inspection has at most 15 seconds. It reserves the last
100 milliseconds of the acquisition budget for final validation.
If timing evidence is missing, the validated cues are still returned with
any independently established menu hints. Playback stays paused. On the
same video, cleanup uses the CC toggle or the confirmed Off choice if
actionable, and independently restores the player's position. Unavailable
controls, page closure or navigation can prevent some cleanup. YouTube may
remember caption preferences or watch history even after visible state is restored.

A rolling line must span the preceding cue and end exactly on the first
word of the new cue, with at least four words and 16 characters. Three
distinct matches on the confirmed automatic choice support
`alignedAutomatic`. A confirmed standard alignment or conflicting automatic
line prevents the automatic hint. Missing standard samples cannot corroborate
the result and do not count as matches. The provider also requires the
independent language check before adding the diagnostic flag. Identical
wording, shared timing or stale overlays can still mislead the comparison.
Cancellation and the overall deadline still interrupt the read.

## Outcomes

| Outcome | Cause |
| --- | --- |
| `success` | Completion evidence established for the requested video. |
| `disabled` | A live collector was requested while the gate is disabled. Nothing was contacted. |
| `no_captions` | An explicit visible absence message in the expanded description, a standalone modern transcript section, the actions menu, or a panel with no visible cues or pending work. |
| `language_unavailable` | The displayed track does not satisfy the language policy. |
| `auth_required` | A visible sign-in prompt for playback or transcript access. |
| `restricted` | An age, membership, private-video or region restriction. |
| `rate_limited` | An unusual-traffic or bot-check notice. |
| `unavailable` | An unavailable video, any other playability error, or an ongoing live stream. |
| `identity_mismatch` | URL, rendered identity or navigation disagree with the request, or the confirmed rendered identity disappears. |
| `incomplete` | Search, hidden cues, loss or replacement of observed cue rows, a continuation still pending at the deadline, or cues still rendering or unavailable when completion is checked. |
| `ambiguous` | A panel already open, an unverified panel target or video marker, a detached opener, a panel that closes or is replaced during the read, nested visible cues, multiple visible cue sources or timestamps, changed cue data or track metadata, an unrecognized panel message or an absence message alongside cues after loading, an unusable language tag, or an unexpected reader error. |
| `malformed` | An unreadable timestamp, invalid cues, missing or invalid fixture track identity, an exceeded size limit, or an invalid or uncorrelated response. |
| `timeout` | The acquisition deadline passed before any cues were found or before a complete response could be sent. A collection tab whose reader never announced itself can also time out. |
| `cancelled` | The caller cancelled, a newer acquisition superseded this one, or the collection tab was closed. |
| `transient` | The collection tab could not be created or its reader could not be reached. |

Visible barrier labels are matched in English and French. Hidden text is
excluded from barrier and track label decisions. Named controls use an
explicit `aria-label` when present, then their visible text as a fallback.
The reader stops on every detected barrier and makes no further request.
The future runner should pause on `auth_required`, `restricted`,
`rate_limited` and `disabled`. It should mark `incomplete` as `needs_review`
and preserve the last valid track.

## Cancellation and cleanup

Cancellation, supersession, a deadline or a closed tab each end the
acquisition promptly. The collector removes its `onRemoved` and `onMessage`
listeners. If it already sent the read request, it sends a best-effort
cancel. It then closes the tab, including a tab that the browser reports only
after the read was cancelled. The provider clears its timer and abort
listener. The reader disconnects its mutation observer and closes its own
panel if it is still open and linked to the opener on the confirmed video.
If cancellation, supersession or a deadline ends the read before the
transcript item is selected, the reader dismisses its own legacy actions
menu using the fixture's **Close actions menu** button if it is actionable and
the same open menu is still linked to its opener on the confirmed watch
view.
It removes its navigation listeners after the final checks and response
delivery. The adapter leaves stored transcripts untouched.

## Synthetic layout contract

| Element | Modern layouts | Legacy layout |
| --- | --- | --- |
| Rendered identity | `ytd-watch-flexy[video-id]` | same |
| Watch metadata | `ytd-watch-metadata` | `ytd-video-primary-info-renderer` |
| Path to the control | `ytd-text-inline-expander #expand`, then the button in `ytd-video-description-transcript-section-renderer` | `ytd-menu-renderer` button, then `ytd-menu-service-item-renderer` in `ytd-menu-popup-renderer` |
| Explicit absence message in fixtures | Visible `ytd-message-renderer` in the expanded description or in a standalone transcript section | Visible `ytd-message-renderer` in the open actions menu |
| Open panel | `ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-searchable-transcript"]` with `visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"` | visible `ytd-transcript-renderer` |
| Cue list and cue | `ytd-transcript-segment-list-renderer` and `ytd-transcript-segment-renderer`, or `transcript-segment-view-model` directly within the expanded panel | `ytd-transcript-body-renderer` and `.cue-group` |
| Timestamp and text | `.segment-timestamp` and `.segment-text` for the segment-list layout, or `.ytwTranscriptSegmentViewModelTimestamp` and `span[role="text"]` for the segment-view layout | `.cue-group-start-offset` and `.cue` |

The layouts share the panel search box
(`ytd-transcript-search-box-renderer input`), the panel message
(`ytd-message-renderer`), the footer label (`ytd-transcript-footer-renderer`),
the playability error (`yt-playability-error-supported-renderers`), the
player (`.html5-video-player` with `playing-mode`, `.ytp-play-button`) and
the live-stream metadata in the document head (`meta[itemprop="isLiveBroadcast"]`
without `meta[itemprop="endDate"]`). Accessible names are matched in English
and French: **Show transcript**, **Open transcript**, **Afficher la
transcription**, **Ouvrir la transcription**, **More actions**, **Autres
actions**, **Close actions menu**, **Fermer le menu des actions**,
**Close transcript** and **Fermer la transcription**. The reader
excludes evidence from subtrees marked `hidden` or styled with
`display: none`, `content-visibility: hidden` or zero opacity. A child
inside a fully transparent ancestor contributes no evidence even when its
own opacity is nonzero. Nonzero opacity leaves rendering evidence eligible.
`content-visibility: auto` remains eligible for rendered evidence.
Cue text, timestamps and absence messages also exclude text whose effective
CSS `visibility` is `hidden` or `collapse`. A descendant with effective
`visibility: visible` can still contribute its text. The reader uses
computed styles in connected documents and inherits supported inline
visibility values in detached fixtures. It applies default HTML rendering
in detached fixtures, including the default hidden display of elements such
as `style`. The first direct `summary` and its descendants can render in
closed `details`. The remaining content follows the computed
`::details-content` style in connected Chromium documents and the
`open` attribute in detached fixtures. The reader skips the descriptive
subtrees of SVG `title` and `desc` elements and includes rendered SVG text.

## Tests

Automated tests are credential-free and never contact YouTube or Google.

- `tests/unit/transcript-panel-reader.test.ts` runs the provider, protocol,
  listener and reader against synthetic pages in happy-dom with fake timers.
  It covers:
  - modern English and French layouts, and legacy English and French layouts;
  - section headers, long videos, equal-second and repeated cues, a silent
    ending, an unknown language, and pausing;
  - delayed rendering, loading and partial panels, cues still being filled
    in without adding rows, delayed appends after continuation markers
    disappear, sequential and stalled continuations, replaced cues including
    after a pending row, hidden continuation markers within and beside the
    cue list, search, hidden cues, visible cues outside the selected source,
    and malformed timestamps;
  - explicit absence, barrier precedence in description, menu and panel
    notices, hidden notice text, loading descriptions, and transient legacy
    absence while a linked control's label is pending;
  - navigation, URL changes without events, identity disagreement, loss of a
    previously confirmed identity, and pre-opened or replaced panels;
  - every barrier class, including mid-read barriers during optional player
    settings and timing comparison;
  - cancellation cleanup, sender and payload rejection, supersession after an
    identified or unresolved panel open, and deadlines and cancellation while
    waiting for cleanup;
  - final track identity checks and independent storage and refresh of two
    fixture tracks with the same language and caption type.
- `tests/unit/transcript-panel-provider.test.ts` covers:
  - the gate;
  - track metadata and the language policy;
  - duration and order validation;
  - stale and uncorrelated responses, and late superseded responses;
  - cancellation, the deadline;
  - preservation of a stored complete track after a later failed or
    incomplete acquisition.
- `tests/unit/panel-collection-tab.test.ts` mocks `chrome.tabs` and
  `chrome.runtime`. It covers:
  - the disabled gate, through the provider and on a direct call;
  - the canonical background tab, ready-sender filtering and the remaining
    budget;
  - early announcements, a closed tab, and cancellation with a correlated
    cancel;
  - late tab creation, an unreachable reader and the deadline.
- `tests/unit/panel-protocol.test.ts` covers message, sender, timestamp and
  URL validation.
- `tests/e2e/extension.spec.ts` covers:
  - the built demonstration page;
  - CSS-hidden and transparent cue text and timestamps, including visible
    overrides and nonzero opacity in connected and detached documents;
  - panel and continuation loading indicators with visible descendants,
    and nested cue lists with and without visible descendants;
  - native disclosure and stylesheet rendering in connected and detached
    documents, including candidate timestamps, controls and notices;
  - comments sign-in prompts alongside usable transcripts or genuine playback
    and transcript authentication barriers;
  - visible block and table-cell boundaries and contiguous inline cue text
    in offline Chromium fixtures;
  - the unanswered panel request to the built content script;
  - the manifest's unchanged permissions and self-contained `content.js`.

## How to test (happy path)

Prerequisites: Node.js 24 LTS with npm, Brave on macOS, and a checkout of the
branch. Use a temporary Brave profile. No Google account, YouTube page, API
key or network access to YouTube is needed.

1. From the repository root, run `npm ci && npm run build`. Expect both build
   passes to succeed and `dist/` to contain `panel.html` and `content.js`.
2. Open `brave://extensions`, enable **Developer mode**, click **Load
   unpacked** and select `dist/`. Expect a **Tube Corpus** card without any
   new permission warning.
3. Click **Extensions** in the toolbar, then **Tube Corpus**, then **Read a
   synthetic transcript panel**. Expect the **Synthetic transcript panel**
   heading and the line **Live YouTube acquisition: disabled (live validation
   incomplete). This page reads synthetic data only.**
4. Leave **Scenario** on **Modern layout, English interface** and click
   **Read synthetic panel**. Within about a second, expect a JSON result with:
   - `"status": "success"` and `"evidence": "visible_panel_read"`;
   - `videoId` `EXAMPLE0001`, `trackKey` `panel:modern-intro`, `language`
     `en`, `captionType` `automatic`, `complete` `true`, `source`
     `transcript_panel` and `qualityFlags` `["second_resolution"]`;
   - four cues with `endMs` `null`: `1000` **Welcome to the synthetic
     transcript.**, `4000` **Bonjour, café & thé !** twice, and `750000`
     **The last cue is long before the end.**

   **Interactions** must read **pause, expand description, open transcript,
   close transcript**.
5. Select **Modern layout, French interface, long video** and click **Read
   synthetic panel**. Expect `success` with `trackKey` `panel:modern-long`,
   `language` `fr`, `captionType` `unknown`, and `qualityFlags`
   `["second_resolution", "unknown_caption_type"]`. The cues must be, in
   order: `3599000` **Juste avant une heure.**, `3600000` **Une heure
   pile.**, `3723000` **Même seconde, premier.** and `3723000` **Même
   seconde, second.** **Interactions** must read **expand description, open
   transcript, close transcript**.
6. Select **Legacy layout, French interface** and run it. Expect `success`
   with cues `2000` **Ancienne mise en page.** and `5000` **Deuxième
   repère.**, and the interactions **open actions menu, open transcript,
   close transcript**.
7. Select **Outstanding continuation that loads** and run it. Expect
   `success` with cues `1000` **First batch.** and `9000` **Loaded on
   demand.**, and the interactions **expand description, open transcript,
   load more cues, close transcript**.
8. Select **Continuation that never loads**, click **Read synthetic panel**,
   then click **Cancel** within five seconds. Expect `{"status":
   "cancelled"}` and interactions ending with **close transcript**. Run the
   same scenario again without cancelling. After about five seconds, expect
   `"status": "incomplete"`.
9. Run each remaining scenario once and expect these results:
   - **Active transcript search**: `incomplete`;
   - **No transcript offered**: `no_captions` with interactions **expand
     description**;
   - **Sign-in prompt**: `auth_required` with interactions **none**;
   - **In-app navigation during the read**: `identity_mismatch` with
     interactions **expand description, open transcript**.

The walkthrough succeeds when every result and interaction list matches
steps 3 to 9 and no step requires a sign-in or opens a YouTube tab. To clean
up, close the tab and remove **Tube Corpus** from the temporary profile.
Manual validation is pending until the requester confirms it.
