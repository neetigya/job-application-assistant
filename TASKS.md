# Job Application Assistant — Project Tasks

## Latest session (2026-11-03) — Cover letter: PDF attach, shorter ATS letter, sidebar Download

Built + live-tested on 3 fixtures (Claude API mocked). **Uncommitted.**

- **Fill order:** type into a visible/revealed box ("Enter manually") → attach PDF →
  attach .txt → otherwise leave unattached and surface in sidebar. Dropbox/Drive never clicked.
- **File = full letter** (name + contact line, date, "Dear <Company> Hiring Team,", body,
  sign-off); typed-in boxes get body only. PDF built in memory by a no-dependency writer in
  `src/utils/coverLetterFile.ts` — no temp file on disk, nothing to clean up.
- **Prompt:** 150–220 words, 3 short paragraphs, mirrors the JD's exact skill/tool wording
  (`background.ts` `generateCoverLetter`).
- **Sidebar:** every auto-filled letter shows in Workspace with where it went + Download PDF /
  Copy / Revise (`showCoverLetter` message). Switches tab only when user must act. Auto-fill no
  longer overwrites the clipboard.
- **Bug fixed:** `isInCoverLetterSection` rejected every cover-letter field on forms that also
  have a Resume section (i.e. nearly all), so the cover-letter step silently did nothing.
- **Next:** live-test on a real Ashby (upload-only) and Greenhouse (Enter manually) posting;
  then decide whether to commit cover-letter files separately from the older uncommitted work.

## Next session — start here (2026-09-17)

Multi-page step detection was built and live-tested today (see the completed
entry below). Still **nothing is committed** — the working tree now also carries
`src/content/formSteps.ts` (new), `src/sidebar/*`, `test/multipage/` (new) on top
of the uncommitted 2026-09-15 cross-frame work.

To resume:

1. **Re-test on the live Palo Alto Workday application**
   (`paloaltonetworks.wd5.myworkdayjobs.com`). Step 1 → step 2 should now raise a
   "New page detected · My Experience · Step 2 of 6" banner with a **Fill this
   page** button. This is the one thing the synthetic harness cannot prove: it
   mimics Workday's progress bar and id shapes, but only a real tenant settles
   whether the render timing fits the 800 ms quiet window.
2. **The original "Refill does nothing on page 2" report is NOT root-caused.**
   Read that as an open question, not a fixed bug — see Known Issues.
3. Then commit the whole accumulated working tree.
4. Still open from before, untouched today: Greenhouse Country / Location (City)
   React-Selects; re-test Greenhouse standalone and Ashby against the
   custom-select fix; add Work History location for jobs 2-4 and Education 2
   start date; push the Visa application to Review. GM / Zendesk / NVIDIA
   unexercised.

Live-testing setup: `test/multipage/` now holds a working, re-runnable harness
(see its README). The Chrome profile must sit at a SHORT path — the session
scratchpad is deep enough to break chrome.storage via Windows MAX_PATH, which
silently disables all extension storage. If you add a `page.route()` handler, let
`chrome-extension://` URLs `continue()`; aborting them kills the sidebar's own
bundle and looks exactly like messages never being sent (cost an hour today).

Two verification rules from 2026-09-15, still worth keeping:
- **Never trust the fill's own "filled" count** — read the DOM back. A
  React-Select reports filled while showing nothing, and its typing input stays
  empty even on success (the choice is painted into a sibling
  `[class*="singleValue"]` div), so `input.value` is the wrong probe for those.
- **Find the ATS frame by content, not URL** — `frames().find(url.includes(...))`
  can hand back a stale or duplicate frame after the form re-renders. Probe each
  frame for a known field instead.

## In Progress / Known Issues

- [ ] **Workday: education School / Field of Study cannot be filled.** Prompt
      (typeahead) widgets whose lookup returns "No Items." for every query and
      which reject free text on blur. Reported honestly as needing manual entry
      rather than filled. Blocks Save and Continue on My Experience.
      Beware a false positive: before the blur fix these reported filled with
      aria-invalid="false" and only failed on the save round-trip.
- [ ] **"Refill did nothing" on Workday step 2 — cause never established.**
      Reported live 2026-09-17 on the Palo Alto Networks tenant: step 1 filled
      cleanly, step 2's Refill button appeared to do nothing at all. The whole
      path was read through (sidebar button → sidebarHost → background relay →
      every frame → runFill) and no defect was found that explains it; the
      button, the listener, the storage key and the built bundles all check out.
      Two structural weaknesses were fixed as a result (see the completed entry),
      and the failure can no longer be silent — but **do not record this as
      fixed**. If it recurs, the sidebar now names the failure, and that message
      is the next clue.
- [ ] **Workday: no multi-page auto-advance.** The fill handles whichever step is
      on screen; it does not click Save and Continue between steps. Detection now
      exists (formSteps.ts) but advancing is still deliberately the user's call.
- [ ] Verify the overwrite change on Greenhouse (see item 3 above).
- [ ] **Greenhouse Country / Location (City) do not stick.** Both are React-Select
      widgets. The fill reports them filled and `formLogs` records a value, but
      the form still shows them empty afterwards — same controlled-component
      write problem as the date pickers below. The sidebar does report them
      correctly under "Needs attention", so this is a real gap rather than a
      false green check. Location additionally logs `No option matched City
      (Austin)`, so the option-matching may be a second, separate problem.
      Confirmed live on MongoDB/Greenhouse 2026-09-15.
- [ ] **EEO dropdowns unverified.** Gender / Gender Identity / Race /
      Hispanic-Latino / Veteran / Disability logged "No matching pattern" on the
      MongoDB form, but the test resume had no compliance data. Re-run with a
      real profile before concluding anything.

- [ ] Custom React date pickers (e.g. Greenhouse "Ideal start date in office") — controlled components ignore DOM value injection; user must select manually
- [ ] Verify "hear about us" / referral source fills correctly on live forms (pattern added, not yet confirmed)
- [ ] Resume-only answering: when no JD is active, use smarter resume-only prompt (mentioned as future work)

## Completed — Multi-page step detection (2026-09-17)

- [x] **The extension now notices when an application moves to a new page.**
  New `src/content/formSteps.ts`. A fill used to be one-shot, anchored to
  whatever was on screen; advance a step and the sidebar kept showing the
  previous page's results with no way to say "this is a new page". Two things
  make this harder than watching the URL: wizard steps usually do not change it
  (Workday stays on `/apply/applyManually` for all six steps), and React
  re-renders constantly, so "the DOM changed" is not a signal.
  A step is therefore identified by a *signature* — the page's own step label
  where it exposes one, a fingerprint of which fields exist where it doesn't —
  and a change only counts once the DOM has been quiet for 800 ms
  (MutationObserver on `<body>`, plus wrapped `pushState`/`replaceState` and
  popstate/hashchange for wizards that do route). Our injected UI hangs off
  `<html>`, so the watcher never triggers itself, and it is paused for the
  duration of a fill and re-baselined afterwards, so the fill's own writes are
  never mistaken for a page change.
  Label resolution is generic and ordered: `aria-current="step"` → a progressbar
  that names itself → a stepper list with an active item → a heading *inside the
  form* (a heading outside it is the job title, constant across every step).
  Position falls back to counting siblings. Workday injects its own provider
  (`workdayStepLabel`) because its progress bar states both outright.

- [x] **"Fill this page".** A new-page banner in the sidebar's Fill progress tab
  naming the step ("My Experience · Step 2 of 6 · 17 fields"), and — when the
  sidebar is closed — a small dismissible on-page pill, one per step, so the
  prompt is not invisible to someone who keeps the panel shut. Neither
  auto-fills: Review must never be filled or advanced automatically.
  The resume PDF is re-attached only when *that step* has an empty file input,
  which is what Workday actually needs (My Experience asks for it, step 1 does
  not) — previously "attach the PDF" was a property of the whole fill.

- [x] **Where the button appears** (screenshots: `test/multipage/shot-banner.png`,
  `shot-pill.png`). Sidebar: top of the **Fill progress** tab, replacing the
  previous page's stale results; the sidebar auto-switches to that tab on
  detection, except while the user is typing in Workspace, where it shows a dot
  on the tab instead of yanking the panel away. On-page: a dark pill bottom-right,
  only when the sidebar is closed, once per step, auto-dismissed after 15 s.
  Caught while documenting this: the pill hardcoded `attachPdf: false` while the
  sidebar button decided per step, so on Workday's **My Experience** — the one
  step that wants the resume upload — the pill would have skipped attaching the
  PDF. Both paths now share the same rule.

- [x] **Per-step results.** Each step keeps its own record; finished steps
  collapse into an "Earlier pages" strip, and returning to a filled step restores
  that step's field list instead of re-prompting. Caught by the harness: without
  the restore, the panel came back completely empty, with no Refill button.

- [x] **Removed the service-worker round-trip for the top frame.** sidebarHost is
  part of the same content-script bundle as the fill, so a sidebar click now
  calls it in-process and only *child* frames go through the background relay
  (`excludeTop` stops the top frame double-filling). That hop was the one link in
  the chain with no error path — its callback exists purely to consume
  `lastError` — so a service worker that failed to wake, or a context invalidated
  by an extension reload, made the button do nothing with nothing logged.

- [x] **Silence is now impossible.** The sidebar arms a 2.5 s acknowledgement
  timer on every trigger and reports "The page didn't respond" if no frame picks
  it up; `runFill` emits a `complete` event from its catch block, so a throw can
  no longer leave the panel spinning; and a fill that matched nothing says so.

- [x] **Type checking restored.** `npx tsc --noEmit` had 18 errors, all one root
  cause: @types/chrome 0.1.x made `storage.get` generic (`get<T = …>`) and
  inferred `T` as `{}` wherever the callback parameter was unannotated, making
  every property access an error. The build never caught it because ts-loader
  runs `transpileOnly`. Fixed by naming the stored shape at each call site;
  `npm run typecheck` now exists so it stays at zero.

  **Live verification (2026-09-17)** — 19 checks across two wizard shapes, all
  passing, all read back out of the live DOM: a Workday-shaped wizard served at a
  real `myworkdayjobs.com` host, and a generic `aria-current` stepper on an
  unknown ATS host. Covers detection without a URL change, the on-page pill, the
  sidebar banner and its step/position text, "Fill this page" actually filling,
  the history strip, not re-prompting on a revisited step, the no-pickup error
  path, and — importantly — that clicking "Add Another" on a repeating section
  does **not** read as a new page. Harness kept at `test/multipage/`.
  **Not yet run against a real Workday tenant** — see "Next session".

## Completed — Cross-frame fill + custom-select misclassification (2026-09-15)

- [x] **Fill never left the main frame — iframed ATS forms filled nothing.**
  Reported live: on `mongodb.com/careers/jobs/8065483` the console showed
  `Filled 0/1 fields` and the form stayed empty. MongoDB embeds the whole
  Greenhouse application as `#grnhse_iframe` → `job-boards.greenhouse.io`. All 34
  fields live in that child frame; the top document holds one stray input, which
  is the `1`. The fill was main-frame-only by construction: `popup.ts` sent
  `fillForm` with `{ frameId: 0 }`, and the sidebar dispatched `jae_fill_triggered`
  as a `window` CustomEvent, which cannot cross a frame boundary. (`emitFillProgress`
  already posted to `window.top`, so progress *reporting* had been built for
  iframes all along — only triggering had not.)
  Fix: the trigger now reaches every frame. `popup.ts` drops `frameId`; the
  sidebar's Fill / Reupload / Refill go through a new background relay
  (`jae_fill_broadcast` / `jae_reupload_broadcast` / `jae_refill_broadcast`),
  which re-sends to all frames via `chrome.tabs.sendMessage` with no `frameId`.
  Refill is safe to broadcast because `refillRegistry` is per-frame — only the
  frame that filled a field knows its id. New `isFillableFrame()` lets each frame
  decide whether it holds the form: noise frames (reCAPTCHA, analytics pixels)
  are excluded by URL, a frame needs 3+ candidate fields, and the top frame
  stands down below that threshold when it contains a large non-noise iframe —
  otherwise both frames fill and the sidebar gets two competing `complete` events.
  Job data still comes from the top frame and rides along in the message, since
  an embedded ATS frame cannot see the posting; the sidebar path now prefers the
  JD the user explicitly captured over the scraped one (it previously passed
  `null` job data entirely).

- [x] **Every plain text field on a Greenhouse form was skipped as a "custom select".**
  Found while verifying the above — and this one is NOT MongoDB-specific, it
  would fire on any form that puts a React-Select near a text input.
  `isCustomSelectInput` walks up 8 ancestors and calls
  `ancestor.querySelector('[class*="indicator"]')`, which searches the ancestor's
  whole subtree — so once the walk reached a shared row wrapper it matched a
  *neighbouring* field's dropdown arrow. Live evidence: `first_name`, `last_name`,
  `email` matched a `select__indicators` div 3 levels up belonging to the Country
  dropdown; `phone` matched at depth 4. Name, email, phone, LinkedIn, GitHub and
  Website were all silently skipped, never even reaching the fill log.
  Fix: the walk now stops at the first ancestor wrapping more than one field
  (`countOwnFields`), since a genuine custom select wraps exactly one input.
  Hidden inputs are excluded from that count — React Select renders one next to
  its visible input to carry the submitted value. `findCustomSelectContainer`
  got the same guard so it cannot return a shared wrapper and click the wrong
  dropdown.

- [x] **Generic job extraction: empty company, polluted title.**
  Console read `Detected job: Senior Software EngineerAtlanta; Austin; ... Washington DC at `.
  `extractGenericJob` hardcoded `company: ''`, so every non-ATS careers site
  produced a nameless job and the AI answer prompts were built without the
  employer's name. The title fell through to `getText('h1')`, whose `textContent`
  swept in all 17 location chips nested in MongoDB's h1.
  Fix: company now reads JSON-LD `hiringOrganization` → `og:site_name` →
  `application-name` → a hostname fallback; title prefers `og:title`, then the
  h1's own first text run (`firstTextLeaf`) before the whole subtree. JSON-LD
  parsing now scans **all** `ld+json` blocks and `@graph` entries instead of only
  the first script — MongoDB's first block is not a JobPosting at all, so the
  structured-data path was being missed even where it existed. Console now reads
  `Detected job: Senior Software Engineer at MongoDB`.

  **Live verification (2026-09-15)** — fresh Chrome profile, extension loaded,
  dummy resume seeded, real MongoDB posting. Values read back out of the live DOM
  rather than trusted from the fill's own count: First Name, Last Name, Email,
  Phone, Website, LinkedIn, GitHub all populated, plus "How did you learn about
  this job? = LinkedIn" and sponsorship = No. `Filled 0/1` became **11/23**, via
  both the popup path and the sidebar path, with progress streaming correctly
  from the iframe up to the top-frame sidebar. Not yet tried with the real
  resume, and not yet tried on any board other than MongoDB/Greenhouse — see
  "Next session" above.

## In Progress — Design Handoff (2026-08-06)

Second design pass (`design_handoff_settings_redesign/`) reviewed against the live codebase. Verdict: the base visual redesign (README.md — popup, sidebar, settings tokens/layout, dual resume mechanism, JD select/remove split) was already fully implemented in the prior phase; only gap found was the theme toggle missing from popup/sidebar headers, now fixed. Sequencing agreed with design: ship visual redesign (done) before Smart Fill (new runtime capability, not yet started).

- [x] Theme toggle in popup + sidebar headers (2026-08-06)
  Sun/moon icon button added next to the settings gear in both `popup.html`/`popup.ts` and `sidebar.html`/`sidebar.ts`, reusing the existing `jae_theme` storage key and toggle logic already shipped in `options.ts`. Verified with a scripted Playwright pass against the built `dist/` extension (loaded unpacked, popup + sidebar screenshotted in both themes) — confirms toggling in one surface is picked up by another surface on next load.

- [x] Fix false-positive "filled" status on Ashby (and likely other resume-autofill ATS) forms (2026-08-06)
  Live bug caught on a Higharc/Ashby application: sidebar showed "Why Higharc?" as filled (green check) but the textarea was actually empty on the page. Root cause (user's diagnosis, confirmed by code read): `runFill()` in `content.ts` filled text fields (including AI-generated open-ended answers) *before* attaching the stored resume PDF; Ashby's own resume-upload autofill then re-rendered the form and wiped fields we'd already written, after we'd already reported them filled. `fillOpenEndedWithAI` also set `filled = true` unconditionally with no read-back check.
  Fix: reordered `runFill()` to attach the resume PDF **first**, wait `RESUME_AUTOFILL_SETTLE_MS` (1.5s) for any site-triggered autofill to settle, *then* run the rest of the fill sequence — so our writes land last. Existing "skip already-filled fields" logic means this doesn't clobber anything the site's own autofill got right. Not a full fix for every ATS/timing combination (a site with a longer resume-parse delay than 1.5s could still exhibit this) — a proper fix needs the read-back verification from the Smart Fill milestone below.
  Also added a "Refill" button to the sidebar's Fill Progress header (visible once a fill completes, disabled while filling) — previously the only re-fill trigger was the empty-state button, which disappeared after the first fill, so there was no way to re-run a fill from the sidebar once one had already happened. Reuses the existing `triggerFill` message path unchanged.

- [x] On-page fix icon + read-back "unconfirmed" state (2026-08-06)
  Scoped-down version of Smart Fill: option 3 of the three below ("icon + read-back, no candidate ranking"), picked to fix the actual false-green-checkmark bug (hit twice on Higharc/Ashby) without building the larger candidate-ranking system. New `src/content/fieldFixOverlay.ts` module (mirrors `selectionToolbar.ts`'s page-injection pattern: inline-styled elements on `document.documentElement`, works in iframed ATS forms). Scope: applies only to plain text/textarea AI-generated answers in `fillOpenEndedWithAI` — NOT custom-dropdown answers (click-driven via `activateCustomSelect`, not a controlled-input write, no observed failures there).
  - **Read-back check**: ~500ms after writing an AI answer, re-reads the field's value and compares. Mismatch → field flips to `unconfirmed` status, both in the on-page icon and the sidebar (new amber "May not have saved" group in Fill Progress, between "Needs attention" and the filled chips).
  - **On-page icon**: appears on focus of any AI-written text/textarea field (amber if unconfirmed, neutral otherwise). Click opens a small popup: **Regenerate** (re-asks Claude with the same field context) or **Write custom** (free-text edit). Both paths re-run the read-back check and propagate the new status/value back to the sidebar via a new `field_update` fill-progress message type (relayed through `sidebarHost.ts` alongside the existing `field`/`ai_thinking`/`pdf` types).
  - Sidebar's unconfirmed group is informational only (no remote-focus-the-page-field action) — the on-page icon is the sole interactive fix entry point, per the chosen scope.
  - **Not yet live-tested** against a real ATS (Workday/Greenhouse/Ashby) — `npm run build` + typecheck are clean, but the actual read-back timing/false-positive rate on a controlled-component framework hasn't been verified on a live posting yet. Do that before trusting the unconfirmed signal.

- [x] Fix icon not appearing on live test (2026-08-06)
  User tested the fix icon on a live posting right after building it — icon never showed. Found a likely root cause by re-reading `fieldFixOverlay.ts`: focusing a field very often triggers the browser's own native scroll-into-view, firing a `scroll` event immediately after `focusin` — and the overlay's scroll handler was calling `hideIcon()`, so the icon could show for a single frame and vanish the instant the field was focused. Changed `onScroll` to reposition the icon/popup instead of hiding them. Also switched focus detection from `e.target` to `e.composedPath()[0]` (correct behavior if a field ever lives inside a shadow root — `e.target` gets retargeted to the shadow host and would never match the registered element) and added `logger.debug` calls at registration and at focus-miss so a future report can be diagnosed from the console (flip `DEBUG` in `src/utils/logger.ts`) instead of guessing blind.
  **Still needs a live re-test** — the scroll-hide bug is the most likely explanation found by code review, not confirmed live.

- [x] Split Refill from resume re-attach (2026-08-06)
  "Refill" used to always re-run `injectResumePDF()` first, which could re-trigger the site's own resume-upload autofill and disturb fields the user had just manually fixed. Refill now skips PDF attach entirely (`runFill(..., attachPdf: false)`); the very first fill (empty-state button / popup "Fill this application") still attaches it. Added a separate "Reupload" button next to Refill in the Fill Progress header (`sidebar.html`/`sidebar.ts`) that does only the PDF attach, via a new `jae_reupload_triggered` window event (relayed by `sidebarHost.ts`'s new `triggerReupload` action) — doesn't touch any other field, and patches the sidebar's existing "Documents" chip in place rather than re-running the whole fill-progress view.

- [ ] **Smart Fill (confidence-based autofill)** — not started, next milestone. **NEXT SESSION: resolve scope question below before writing any code.**
  Addendum doc: `design_handoff_settings_redesign/02-smart-fill-workflow.md`. Replaces binary filled/needs-attention with three states: `needs_input` / `unconfirmed` ("may not have saved" — value written but read-back didn't confirm it stuck, common on React/Angular-controlled Workday fields) / `filled`. Adds a unified field-fix popup (ranked candidates, "Use selected" / "Write custom…") reachable from the sidebar Fill Progress list or an on-page icon on the focused field. Needs a real-world spike against Workday/Greenhouse forms first to nail read-back timing and match logic before locking the UI — flagged as a genuinely open question, not a spec gap. Candidate-ranking (the AI matching behind the picker) is the largest single piece of net-new work in the whole handoff — size it on its own before committing to a build estimate.

  **2026-08-06 follow-up:** user hit the on-page icon's absence directly (screenshot of the "Why Higharc?" field on the live Higharc/Ashby posting, no icon present) and asked to scope building it now rather than waiting for the full spike-first plan above. I proposed three options and asked the user to pick one via AskUserQuestion — **the user did not answer; they interrupted the tool call and asked to end the session instead.** Nothing was decided. Options offered, still open:
  1. **Minimal icon now** — on-page icon on the focused field, click opens a small popup with "Regenerate" (re-ask AI) + "Write custom" (free text). No candidate ranking, no read-back detection, no unconfirmed state. Smallest change, directly closes the gap that's now been hit twice.
  2. **Full Smart Fill milestone** — the complete original spec (three-state model, read-back verification, ranked candidate list, both entry points). Needs the live-ATS spike first.
  3. **Icon + read-back, no candidate ranking** — on-page icon, plus an actual read-back check so false "filled" green checkmarks stop happening (the amber `unconfirmed` state), but the fix popup just offers regenerate/custom text rather than a ranked candidate list.
  Start the next session on Smart Fill by re-asking this scope question — don't assume an answer.

## Completed — 2026-09-15 (Workday, live-verified against a real application)

- [x] **Workday write mechanics.** A native-setter write plus input+change was
      silently insufficient: fields passed client-side validation, then Save and
      Continue rejected the step and every block came back aria-invalid. Fixed by
      dispatching the full keystroke sequence (keydown/beforeinput/input/keyup/
      change) plus a real blur — no trusted events needed, so it works from a
      content script. Role descriptions and dates now survive the save.
- [x] **Cascading Country -> State**, previously skipped outright. Changing
      Country clears State and never restores it, so Country is written first and
      skipped when already correct. Verified end-to-end through the extension.
- [x] **"How Did You Hear About Us?"** now fills. The old implementation opened
      the menu with a synthetic ArrowDown, measured live to return zero options,
      so this field had never worked on Workday.
- [x] **Work history and education** fill, including split month/year date
      sections and dynamic non-sequential block ids.
- [x] **Resume schema**: WorkHistory.location and Education.startDate added to
      the builder — both required by Workday, both previously guessed.
- [x] **Per-field Retry for fields that could not be filled.** They now reach the
      sidebar at all (previously dropped), with a working Refill button.
- [x] **Full fill overwrites** already-filled fields; per-field control moved to
      the Refill button.
- [x] Generic-pass corruption fixed: Middle Name got the surname; Address Line 2,
      County and Workday's website URL rows got the home address; Phone Device
      Type got the phone number ("Invalid id for field"); the AI pass wrote prose
      into a dropdown.

## Completed

- [x] Workday page 2 fixes: nested dropdowns, postal code, address line 1, phone extension (2026-08-20)
  Continuing the page-by-page Workday walkthrough (Elevance Health "My Information" page). Four issues, all fixed:
  1. **New `src/content/workday.ts` module** (as agreed, now that we hit a genuinely Workday-specific quirk instead of a cross-ATS one). Workday renders some dropdowns — "How Did You Hear About Us?" among them — as a two-level picker: a flat category list (Career Fair, Employee Referral, Social Media/Job Board, ...) where each row drills into a submenu, rather than exposing every real option up front. The existing `activateCustomSelect` only ever handled flat single-level lists, so "linkedin" never matched anything and either left the field empty or (per the earlier session) picked up whatever Workday pre-filled. Added `activateNestedWorkdaySelect(typingInput, container, keywords, categoryKeywords)`: opens the menu, clicks the matching category row, waits for the sublist, then matches the real target inside it. Wired in as a fallback in `fillOpenEndedWithAI` — tries the normal flat match first, and only drills in via the Workday path if that fails and `isWorkdayPage()` is true. `getKnownFieldValue`'s Referral Source entry now also returns `categoryKeywords: ['social media', 'job board']` so this specific field can find its way to "LinkedIn".
  2. **Postal Code field was getting filled with "Austin, TX"** instead of a real zip. Root cause: Workday groups City/State/Postal Code/Address Line 1 under a shared "Address" section, and `getFieldHint`'s ancestor-label walk pulled that "Address" heading text into the postal code field's hint, matching the generic `/location|address/` catch-all pattern (which fills `city, state` text) before anything more specific could. Added dedicated `postal.?code|zip.?code|\bzip\b` and `address.{0,4}line.{0,4}1|street.?address` patterns *before* the generic fallback in the mappings array (first-match-wins), plus new `location.zipCode` / `location.addressLine1` resume fields (Settings → Resume → Personal & Relocation: "Street Address" and "Postal / Zip Code").
  3. **Phone Extension field was filled with the full phone number.** The `phone|telephone|mobile|cell|tel` pattern is a plain substring match against the field's hint, so a "Phone Extension" field (containing the word "phone") matched it too. Added a negative-lookahead exclusion (same technique as the earlier referral-name fix) so extension fields fall through and stay correctly empty — no new data field needed since there's nothing to fill in with by design.
  4. **Added "Phone Type" as a resume field** (Settings → Resume → Personal & Relocation, Mobile/Landline/Not specified) since Workday's "Phone Device Type" dropdown (Personal Landline / Personal Mobile) has no sensible hardcoded default — left unfilled if the user hasn't set a preference, filled via the existing `<select>` known-field path (`fillSelectElements`) if they have.
  `npm run build` + `tsc --noEmit` clean (same 7 pre-existing unrelated errors). **Not yet re-tested live** — next step is reloading the extension, refilling this same Elevance Health page, and confirming the nested LinkedIn selection, postal code, address line 1, and phone extension all come out right.

- [x] Grounded "previously worked here?" answer, start of Workday pass (2026-08-20)
  Started a page-by-page Workday walkthrough (Elevance Health application, agreed to build a dedicated `src/content/workday.ts` module once we hit genuinely Workday-specific quirks — this fix isn't one, since the same question hit Ashby earlier). Page 2 ("My Information") showed "Have you previously worked for or are you currently working for Elevance Health?" answered "Yes" — wrong (Employee ID/company email below were correctly left blank, which only makes sense if the answer is "No"). This question was going through the new AI yes/no fallback, and letting an LLM freely guess employment history at a *specific named company* is unsafe — a wrong "Yes" could sink a real application. Added a dedicated `getKnownFieldValue` pattern instead: matches "previously worked/employed" or "current/former employee of" phrasing, then checks the candidate's own `workHistory` company names against the question text itself (the employer name is always embedded in the question, e.g. "...for Elevance Health?") — answers "yes" only on an actual match, "no" otherwise. Applies to both radio and button groups automatically since both already route through `getKnownFieldValue`; no longer reaches the AI fallback for this question type.
  `npm run build` + `tsc --noEmit` clean (same 7 pre-existing unrelated errors). **Not yet re-tested live** — next step is reloading the extension and re-running "Fill this application" on the same Elevance Health page to confirm.

- [x] Fix radio-group mismatches + referral-name false positive (2026-08-20)
  Live re-test on the same Allara/Ashby form surfaced two bugs, both introduced/exposed by the Yes/No fallback above:
  1. **Race filled "Hispanic or Latino" instead of "Asian"; Gender didn't fill at all.** `fillRadioGroups` had only ever matched literal `"yes"`/`"no"` keywords — it never used the multi-value keyword arrays `getKnownFieldValue` returns for gender/race/veteran (`['asian']`, `['male','man']`, etc.), so those fields could never be correctly selected even with valid resume data. The new AI yes/no fallback made it worse: with no keyword match, it fired on the 8-option race group, got back a generic `"no"` from Claude, and a plain `.includes('no')` check on radio label text matched **"Hispanic or Lati`no`"** — "latino" literally contains "no". Fixed two ways: (a) `fillRadioGroups` now tries every candidate keyword against each radio's value/label text using the same `matchesKeyword` fuzzy-match `fillSelectElements` already uses for `<select>`, so multi-option enum fields resolve correctly; (b) the AI yes/no fallback is now scoped to radio groups with *exactly 2 options whose text actually starts with "yes"/"no"* — gender/race/veteran (3+ options) can never reach that path again, so an unset compliance field now fails safely (stays unfilled) instead of picking a wrong option.
  2. **"Did someone refer you to apply? If so, provide their name and affiliation." was filled with the candidate's own name instead of "N/A".** The sync-fill pattern list has `\bname\b → fullName`, which is far too broad — it also matched this field's "their name" phrasing before the AI open-ended pass ever saw it (already-filled fields are skipped). Added a negative-lookahead exclusion (`refer`, `emergency contact`, `their name`) so third-party-name questions fall through to `fillOpenEndedWithAI` instead, which now answers "N/A" (or a real name/affiliation if the Q&A bank has one) via Claude, using the field's actual question text.
  `npm run build` + `tsc --noEmit` clean (same 7 pre-existing unrelated errors, unchanged). **Not yet live-tested** — Phone Number and LinkedIn URL were also reported not filling on this same run; nothing in this diff touches that sync-fill path, so cause is still open — need a fresh `form_logs.json` export from the next test to diagnose those two.

- [x] AI fallback for custom Yes/No fields + SMS consent preference (2026-08-20)
  Diagnosed from a live `form_logs` export on an Ashby application (Allara Health): 7/15 fields failed. Two root causes, both fixed:
  1. **No AI fallback for radio/button-group Yes/No questions** — `fillOpenEndedWithAI` already asks Claude when a text field or custom dropdown has no known pattern, but `fillRadioGroups`/`fillButtonGroups` only ever checked the fixed `getKnownFieldValue()` pattern list and gave up otherwise. That's why job-specific questions like "comfortable working 3 days/week in office?", "previously employed by [company]?", "non-compete restriction?" all failed — nothing hardcoded could ever match them. Both functions are now async and fall back to a new `generateYesNo` background action (Haiku, 5-token binary classification, not the Sonnet prose model) when no known pattern matches, mirroring the existing text-field AI fallback. `fillRadioGroups` moved out of the synchronous `fillApplicationForm()` pass into its own awaited step in `runFill()` (alongside `fillButtonGroups`) so both have resume/JD context available.
  2. **"Consent to receive text message updates" had no known-field pattern at all.** Added as a *learned preference* rather than a hardcoded default per user request: new `jae_sms_consent_pref` storage key (`'yes'|'no'`, defaults `'no'`), with a toggle in Options → Preferences → Communication. `fillRadioGroups`/`fillButtonGroups` apply the stored preference to any matching field; if the user then manually picks a different answer on a live form, a change/click listener (attached only after our own synthetic fill events, so it doesn't self-trigger) updates the stored preference and shows a toast ("Preference updated — text message consent set to..."), so the extension adapts after one real answer.
  Gender/Race/Veteran EEOC radios also failed on this form, but that traced to the compliance fields being unset in the saved resume, not a code bug — flagged for the user to verify in Settings → Compliance/EEO rather than "fixed" here.
  `npm run build` + `tsc --noEmit` clean (same 7 pre-existing unrelated type errors as main, unchanged). **Not yet live-tested** on the actual Allara/Ashby form — the fix is derived from the log + code read, not confirmed against the live page yet.

- [x] Q&A Bank download/import (2026-08-20)
  Options → Q&A Bank → "Download" exports the full bank as `qa_bank.json` (`JSON.stringify(bank, null, 2)`, reuses the `downloadFile` helper already used for form-logs export). "Import" opens a file picker, validates the file is a JSON array of `{question, answer}` objects (skipping any malformed entries, with a count in the status message), then routes the parsed pairs through the existing preview-panel flow — including the same normalized-question duplicate check ("Similar to existing… Replace instead") the pasted-text parser uses, so re-importing an old export doesn't silently duplicate everything. No new Claude API call for import (unlike the free-text parser) — matching is a local case-insensitive/whitespace-normalized string compare, not semantic similarity, since imported pairs are already structured. `npm run build` clean. **Not yet live-tested** in the browser (chrome.storage/file-picker flow needs an actual loaded-unpacked-extension pass).

- [x] Full UI redesign — light theme (2026-08-05)
  Complete visual overhaul of all three surfaces using indigo accent, warm neutral palette, and system font. Popup: single "Fill this application" primary button, two secondary tiles (Check match / Cover letter), footer text links, detected-job chip with ✕ clear. Sidebar: persistent match card with SVG circular progress ring, tab renamed to "Fill Progress", progress summary bar + "Needs attention" group first + filled fields as wrapping chips. Options/Settings: left nav switches content sections (no more scroll), Resume section has two clearly separated PDF mechanism cards (parse vs. attach), 8 sub-tabs for resume fields, Projects promoted to its own nav section.

- [x] Dark mode (2026-08-05)
  Full dark theme using `data-theme="dark"` on `<html>`. CSS vars overridden in popup.css, sidebar.css, and options.html inline styles. Toggle in Settings → Preferences persists to `chrome.storage.local` (`jae_theme`). Popup, sidebar, and options all read theme on load — all three surfaces stay in sync.

- [x] AI answer quality improvements (2026-08-05)
  Switched answer generation and cover letters to `claude-sonnet-4-6` (Haiku remains for PDF parsing and formatting tasks). Rewrote open-ended prompt: Claude now reads the question carefully, draws from ALL resume sections + common questions + Q&A bank, uses the Q&A bank as the primary voice/style guide, avoids verbatim copying of the profile summary, and scales answer length to question depth. Why-interested prompt updated to require specific company/role knowledge from the JD.

- [x] Fill Progress empty state with fill button (2026-08-05)
  Fill Progress tab now shows a centered "Fill this application" button when no fill has run yet. Clicking it dispatches `jae_fill_triggered` via sidebarHost to content.ts, which runs the full fill sequence (resume from storage, active JD from session). Fill logic extracted into `runFill()` shared by the message handler and the new window event listener.

- [x] Location autocomplete (2026-08-05)
  After sync fill sets the city text, `fillLocationAutocompletes` re-triggers the Typeahead/autocomplete dropdown and clicks the best city+state match. Avoids wrong selections like "Austintown" when typing "Austin". Also added city/location patterns to `getKnownFieldValue` so combobox-style location fields are handled via `activateCustomSelect` without AI.

- [x] Yes/No button groups (2026-08-05)
  New `fillButtonGroups()` handles Greenhouse-style segmented `<button>` Yes/No controls. `fillRadioGroups` also updated to click the associated `<label>` after setting `.checked` — fixes Greenhouse's visually-hidden radio pattern where React listens to label clicks.

- [x] "Hear about us" defaults to LinkedIn (2026-08-05)
  Added referral source pattern to `getKnownFieldValue` matching label text ("how did you hear about us") AND field name attributes (`referral_source`, `referral`). Fills native `<select>` and custom dropdowns.

- [x] Available Start Date field (2026-08-05)
  New `availableStartDate` field in `CommonQuestions` type and Options → Common Questions. Mapped to date-picker inputs matching patterns like "ideal start date", "when can you start", "availability".

- [x] Sidebar live fill progress (2026-08-05)
  Two-tab sidebar: Workspace + Fields. Fields tab shows a live feed as the form is filled — each field appears with ⟳ while AI thinks, updates in-place to ✓/✗. Fill progress streamed via `window.top.postMessage({ __jae_fill: true })` from any iframe → sidebarHost → sidebar.

- [x] Popup dark theme + fire-and-close (2026-08-05)
  Full dark theme restyle (CSS vars). "Fill Form" closes popup immediately; sidebar opens and shows live progress.

- [x] Stored resume PDF + auto-attach (2026-08-05)
  Upload PDF once in Options → saved to `chrome.storage.local` as base64 (`jae_resume_pdf`). On Fill Form, silently injected into file upload inputs via DataTransfer API. Added `unlimitedStorage` manifest permission.

- [x] Resume PDF parse & fill (2026-08-05)
  Upload PDF → Claude API (native PDF document block, `anthropic-beta: pdfs-2024-09-25`) extracts structured resume data → populates the options form. Separate from stored PDF flow.

- [x] Options page nav scroll-spy + styling (2026-08-05)
  Smooth `scrollIntoView` on nav clicks; scroll event updates active nav item. Color-coded section borders. Nicer entry card styling.

- [x] Q&A Bank improvements (2026-08-05)
  `max_tokens` raised 2000 → 8192 (was silently truncating). Errors propagated to UI. Fixed preview panel not showing. Per-card Save/Discard buttons.

- [x] Personal Q&A Bank (2026-08-05)
  Free-flow entry → Claude parses into structured Q&A pairs → preview with similarity warnings → save. Stored in jae_qa_bank (separate from resume). Injected into generateAnswer and generateCoverLetter prompts automatically. Inline edit/delete. Migrates old 'questions' data on first load.

- [x] Skip already-filled fields (2026-08-05)
  First pass (pattern-matching) and fillSelectElements now skip inputs/selects with non-empty values. AI second pass already did this. Fixes Greenhouse overwriting pre-filled name/email/phone.

- [x] JD History Queue (2026-08-05)
  Replace single Active Job with 10-entry queue. chrome.storage.local for list, session for active selection (deselects on browser close). Dedup by text hash. Click to select, ✕ to remove, hover = full JD tooltip. No auto-select on +JD.

- [x] Projects section in resume (2026-08-05)
  New Project interface, Projects section in options page, included in Claude context.

- [x] AI text quality improvements (2026-08-05)
  Consolidated HUMAN_RULES, cleanGeneratedText() post-processor (strips markdown headers, rewrites em/en dashes). max_tokens bumped to 600 for general answers.

- [x] Clipboard fallback for cross-origin iframes (2026-08-05)
  execCommand fallback + clipboardWrite permission for iframed ATS forms.

- [x] Selection toolbar: Copy + Format on textarea/contentEditable (fc9b55c)
  Works including iframed ATS forms.

## Backlog / Ideas

- [ ] Multiple stored resumes (max 3) with a "default" selection — discussed, explicitly deferred
- [ ] Smarter resume-only mode (use profile summary, skills, and work history to infer best answers without a JD)
- [ ] JD list: allow manual title edit per entry
- [ ] Form fill: wire active JD from session storage into the fill flow (currently popup fill ignores sidebar JD)
- [ ] Workday cascading dropdowns (country → state → city) — currently skipped intentionally to avoid form corruption
- [ ] Multi-step application forms: detect page transitions and re-trigger fill on next page
