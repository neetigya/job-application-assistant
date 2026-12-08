// Workday-specific form-filling. Workday's own ATS pages (workday.com /
// myworkdayjobs.com) render form controls very differently from
// Greenhouse/Ashby/Lever, so that behavior lives here rather than tangling the
// generic fill logic in content.ts.
//
// Everything below was derived from a live Visa Workday application on
// 2026-09-15 (tenant visa.wd5.myworkdayjobs.com) by probing the real DOM, not
// from guesswork. The mechanics are Workday-platform-level (data-automation-id
// values and id naming are Workday's own conventions), so they should hold
// across tenants — but only Visa has actually been exercised so far.

import { logger } from '../utils/logger';

export function isWorkdayPage(): boolean {
  return /workday\.com|myworkdayjobs\.com/.test(window.location.hostname);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Workday's option labels use typographic punctuation — "Master’s or Equivalent
// Second-Degree" with U+2019 — while a resume stores "Master's" with an ASCII
// apostrophe. Without folding those to the same character every degree match
// fails on that one byte (confirmed live 2026-09-15). Same for curly quotes and
// the en/em dashes Workday uses in "First-Degree (ISCED 6: BA, BSc…)".
const norm = (s: string | null | undefined) => (s || '')
  .replace(/[‘’ʼ]/g, "'")
  .replace(/[“”]/g, '"')
  .replace(/[–—]/g, '-')
  .trim()
  .toLowerCase()
  .replace(/\s+/g, ' ');

// ── Value writing ────────────────────────────────────────────────────────────
// Workday is React-controlled: assigning .value directly is ignored because
// React tracks its own last-known value, so the write goes through the native
// setter.
//
// That alone is NOT enough on the My Experience step. Measured live 2026-09-15:
// a native-setter write plus input+change left every field looking correct and
// passing client-side checks, but Save and Continue rejected the step and
// Workday re-rendered the blocks with aria-invalid="true" on each field — its
// own model had never taken the value. Real typing cleared the flag; a plain
// input+change did not, and document.execCommand('insertText') did not either.
//
// Dispatching the fuller sequence a keystroke produces — keydown, beforeinput,
// input, keyup, then change and a real blur — does clear it, and needs no
// trusted events, so it works from a content script. Verified on the exact
// fields that were being rejected.
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

  el.focus();
  el.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));

  if (setter) setter.call(el, value);
  else el.value = value;

  el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: value }));
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
  el.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// Commits the field the way leaving it would: Workday validates several of these
// on blur, and a value written without one stays unvalidated.
function commitBlur(el: HTMLElement): void {
  el.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
  (el as HTMLInputElement).blur?.();
}

// ── Aliases ──────────────────────────────────────────────────────────────────
// Resumes store "TX" and "United States"; Workday's option lists say "Texas" and
// "United States of America". Plain substring matching bridges the country case
// but NOT the state one ("texas".includes("tx") === false), so the abbreviation
// map is required, not a nicety.
const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi',
  MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
  ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee',
  TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
  WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia',
  PR: 'Puerto Rico',
};

const COUNTRY_ALIASES: Record<string, string> = {
  'united states': 'United States of America',
  'usa': 'United States of America',
  'us': 'United States of America',
  'u.s.': 'United States of America',
  'u.s.a.': 'United States of America',
  'uk': 'United Kingdom',
  'great britain': 'United Kingdom',
  'uae': 'United Arab Emirates',
};

export function expandStateName(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return t;
  return US_STATES[t.toUpperCase()] || t;
}

export function expandCountryName(raw: string): string {
  const t = (raw || '').trim();
  if (!t) return t;
  return COUNTRY_ALIASES[t.toLowerCase()] || t;
}

// Workday's "prompt" widgets (How Did You Hear About Us?, School, Field of
// Study) are bare <input type="text"> — no role, no aria-haspopup, no
// aria-expanded — so the generic custom-select detection in content.ts sees a
// plain text box. Untreated, the AI pass then writes a prose sentence into what
// is actually a dropdown (observed live on Visa). The only reliable markers are
// Workday's own sibling nodes and uxi widget attributes.
export function isWorkdayPromptInput(input: HTMLElement): boolean {
  if (!isWorkdayPage()) return false;
  const parent = input.parentElement;
  if (parent && parent.querySelector('[data-automation-id="promptSelectionLabel"], [data-automation-id="promptAriaInstruction"], [data-automation-id="promptIcon"]')) {
    return true;
  }
  let node: Element | null = input;
  for (let depth = 0; depth < 4 && node; depth++) {
    const widget = node.getAttribute('data-uxi-widget-type');
    if (widget && /select|prompt/i.test(widget)) return true;
    // A button-select widget (Phone Device Type, Country, State, Degree) carries
    // its own unnamed, id-less <input type="text"> for typing. That input is
    // visible and untyped, so the generic text pass happily claims it: its
    // label resolves through label[for] to the BUTTON's label, so on a live Visa
    // form "Phone Device Type" matched the /phone/ mapping and the phone NUMBER
    // was written into it. Workday read that as an internal id, reported
    // "Invalid id for field" and cleared the selection back to "Select One".
    // Treat any input living inside such a widget as widget-owned.
    if (node !== input && node.querySelector('button[aria-haspopup="listbox"]')) return true;
    node = node.parentElement;
  }
  return false;
}

// The typing input inside a <button aria-haspopup="listbox"> widget. Those
// widgets are filled through the button (fillWorkdayQuestionSelects, Country/
// State), so the generic custom-select pass must leave their inputs alone.
export function isInsideWorkdayButtonSelect(input: HTMLElement): boolean {
  if (!isWorkdayPage()) return false;
  let node: Element | null = input.parentElement;
  for (let depth = 0; depth < 4 && node; depth++) {
    if (node.querySelector('button[aria-haspopup="listbox"]')) return true;
    node = node.parentElement;
  }
  return false;
}

// Fields the Workday pass owns outright. The generic text pass must not touch
// these: it matches on a hint built partly from the element id, so
// "workExperience-N--location" hits the broad /location|address/ mapping and gets
// the applicant's HOME address, and "...--startDate-dateSectionMonth-input" hits
// /start.?date/ and gets a notice period like "2 weeks" written into a numeric
// month box. Both are silent corruptions that also block Save and Continue.
export function isWorkdayOwnedField(el: Element): boolean {
  const id = el.id || '';
  // webAddress rows are owned too: the generic pass would give EVERY row the
  // same portfolio URL, and before that its "webAddress" id matched the broad
  // /location|address/ mapping and filled them with the home address.
  if (/^(workExperience|education|webAddress)-/.test(id)) return true;
  const auto = el.getAttribute('data-automation-id') || '';
  if (/^dateSection/.test(auto)) return true;
  return false;
}

// ── Option matching ──────────────────────────────────────────────────────────
function bestOption(options: HTMLElement[], wanted: string): HTMLElement | undefined {
  const w = norm(wanted);
  if (!w) return undefined;
  return options.find(o => norm(o.innerText) === w)
      || options.find(o => norm(o.innerText).startsWith(w))
      || options.find(o => norm(o.innerText).includes(w))
      // last resort: the option is a prefix of what we want ("Texas" vs "Texas, USA")
      || options.find(o => norm(o.innerText).length > 2 && w.includes(norm(o.innerText)));
}

// Workday nests the real click handler on an inner promptLeafNode; a synthetic
// click on the outer [role=option] wrapper is swallowed and does nothing.
// Confirmed live 2026-09-15: wrapper click left the menu unchanged, leaf click
// both drilled into a category and selected a leaf value.
function clickOption(option: HTMLElement): void {
  const leaf = option.querySelector<HTMLElement>('[data-automation-id="promptLeafNode"]');
  (leaf || option).click();
}

// ── Button-style single-select (Country, State, Degree, …) ───────────────────
// These render as <button aria-haspopup="listbox">, NOT <select>. On open the
// button gains aria-controls pointing at its own <ul role="listbox">.
//
// Scoping to that listbox matters: other listboxes coexist on the page (the
// phone country-code pill is one), so a global [role="option"] query picks up
// the wrong list — the bug in the previous implementation here.
export async function pickWorkdayButtonSelect(
  button: HTMLElement,
  wanted: string,
  settleMs = 900,
): Promise<boolean> {
  if (!button || !wanted) return false;

  if (button.getAttribute('aria-expanded') !== 'true') {
    button.click();
    await sleep(700);
  }

  const listId = button.getAttribute('aria-controls');
  const list = listId ? document.getElementById(listId) : null;
  if (!list) {
    logger.debug(`[workday] no aria-controls listbox for ${button.id || '(unnamed)'}`);
    button.click(); // close again so we leave the form as we found it
    return false;
  }

  const options = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
  const target = bestOption(options, wanted);
  if (!target) {
    logger.debug(`[workday] no option matching "${wanted}" among ${options.length}`);
    button.click();
    return false;
  }

  const label = target.innerText.trim();
  clickOption(target);
  await sleep(settleMs);

  const ok = norm(button.innerText).includes(norm(label));
  logger.debug(`[workday] ${button.id || 'select'} -> "${button.innerText.trim()}" (${ok ? 'ok' : 'unconfirmed'})`);
  return ok;
}

// ── Cascading Country → State ────────────────────────────────────────────────
// Proven live 2026-09-15: changing Country resets State to "Select One" and it
// does NOT restore when Country is set back. So Country must always be written
// first and allowed to settle before State is touched. This ordering is the
// entire reason these two fields used to be skipped outright.
export async function fillWorkdayCountryAndState(
  country: string | undefined,
  state: string | undefined,
): Promise<{ country: boolean; state: boolean }> {
  const result = { country: false, state: false };

  const countryBtn = document.getElementById('country--country');
  const stateBtn = document.getElementById('address--countryRegion');

  if (countryBtn && country) {
    const wanted = expandCountryName(country);
    // Skip the write if it already matches — every country write wipes State.
    if (norm(countryBtn.innerText) === norm(wanted)) {
      result.country = true;
      logger.debug('[workday] country already correct, not rewriting (would clear state)');
    } else {
      result.country = await pickWorkdayButtonSelect(countryBtn, wanted, 1400);
    }
  }

  if (stateBtn && state) {
    result.state = await pickWorkdayButtonSelect(stateBtn, expandStateName(state));
  }

  return result;
}

// ── Nested multi-level picker (How Did You Hear About Us?, …) ────────────────
// Workday renders these as a text input that opens a menu of CATEGORIES
// ("Job Boards", "Career Site", …); the real options ("LinkedIn", "Indeed", …)
// only appear after drilling into one.
//
// Rewritten 2026-09-15. The previous implementation opened with a synthetic
// ArrowDown keydown, which was measured live to yield zero options — this field
// never filled on Workday. A plain synthetic .click() on the input does open it.
export async function activateNestedWorkdaySelect(
  typingInput: HTMLInputElement,
  _container: Element,
  keywords: string[],
  categoryKeywords: string[],
): Promise<boolean> {
  // Scope to the popup container: the phone country-code pill is also a
  // [role="listbox"] and a global option query matches it by mistake.
  const menuOptions = () => Array.from(
    document.querySelectorAll<HTMLElement>('[data-automation-id="activeListContainer"] [role="option"]'),
  );
  const closeMenu = () => {
    typingInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    typingInput.blur();
  };

  typingInput.click();
  await sleep(900);

  const options = menuOptions();
  if (!options.length) {
    logger.debug('[workday] nested select did not open');
    return false;
  }

  let category: HTMLElement | undefined;
  for (const kw of categoryKeywords) {
    category = bestOption(options, kw);
    if (category) break;
  }
  if (!category) {
    logger.debug(`[workday] no category matched ${categoryKeywords.join('/')}`);
    closeMenu();
    return false;
  }

  clickOption(category);
  await sleep(1000);

  const subOptions = menuOptions();
  let target: HTMLElement | undefined;
  for (const kw of keywords) {
    target = bestOption(subOptions, kw);
    if (target) break;
  }
  if (!target) {
    logger.debug(`[workday] no option matched ${keywords.join('/')} in category`);
    closeMenu();
    return false;
  }

  const label = target.innerText.trim();
  clickOption(target);
  await sleep(900);

  // These are multiselects: a successful pick shows up as a selected pill
  // rather than as the input's value (the input stays empty).
  const picked = Array.from(document.querySelectorAll<HTMLElement>('[data-automation-id="selectedItem"]'))
    .some(p => norm(p.innerText) === norm(label));
  logger.debug(`[workday] nested select -> "${label}" (${picked ? 'ok' : 'unconfirmed'})`);
  return picked;
}

// ── Date fields ──────────────────────────────────────────────────────────────
// Workday splits a date into independent section inputs rather than using one
// date control, which is what mangles dates when a value is written as a single
// string. WHICH sections exist is tenant-configurable: this Visa tenant shows
// month+year on work experience and year-only on education, but another tenant
// can include a day section, order them differently, or (rarely) render one
// plain text input. So discover the sections present and fill what is there
// instead of assuming month+year.
//
// Sections are identified by their data-automation-id suffix
// (dateSectionMonth-input / dateSectionDay-input / dateSectionYear-input), which
// is Workday-internal and stable. Deliberately NOT by aria-label ("Month",
// "Year"), which is localized and would break on a non-English tenant.
export interface DateParts { month?: number; day?: number; year?: number }

export function setWorkdayDate(
  scopeIdPrefix: string,
  parts: DateParts,
): { wrote: boolean; sections: string[] } {
  const sections = Array.from(document.querySelectorAll<HTMLInputElement>(
    `input[id^="${scopeIdPrefix}"][data-automation-id^="dateSection"][data-automation-id$="-input"]`,
  ));

  if (sections.length) {
    const filled: string[] = [];
    for (const el of sections) {
      const kind = (el.getAttribute('data-automation-id') || '')
        .replace(/^dateSection/, '').replace(/-input$/, '').toLowerCase();

      let value: number | undefined;
      if (kind === 'month') value = parts.month;
      else if (kind === 'year') value = parts.year;
      // A day section is usually required once present, but a resume rarely
      // records one — default to the 1st so the date validates rather than
      // leaving the field incomplete and blocking Save and Continue.
      else if (kind === 'day') value = parts.day ?? (parts.year ? 1 : undefined);

      if (value === undefined) continue;
      setNativeValue(el, kind === 'year' ? String(value) : String(value).padStart(2, '0'));
      filled.push(kind);
    }
    return { wrote: filled.length > 0, sections: filled };
  }

  // Fallback: a single text input. Honour the placeholder's field order so a
  // DD/MM/YYYY tenant does not get a US-ordered string written into it.
  const single = document.querySelector<HTMLInputElement>(`input[id^="${scopeIdPrefix}"]`);
  if (!single || !parts.year) return { wrote: false, sections: [] };

  const ph = (single.getAttribute('placeholder') || '').toUpperCase();
  const mm = String(parts.month ?? 1).padStart(2, '0');
  const dd = String(parts.day ?? 1).padStart(2, '0');
  const yyyy = String(parts.year);
  const value = ph.startsWith('DD') ? `${dd}/${mm}/${yyyy}`
              : ph.startsWith('YYYY') ? `${yyyy}-${mm}-${dd}`
              : `${mm}/${dd}/${yyyy}`;
  setNativeValue(single, value);
  return { wrote: true, sections: ['single'] };
}

// Parses the date shapes a resume realistically stores into month/year parts.
// Returns undefined month for year-only values so education fields stay clean.
export function parseResumeDate(raw: string | undefined): { month?: number; year?: number } {
  const s = (raw || '').trim();
  if (!s) return {};
  if (/^(present|current|now)$/i.test(s)) return {};

  let m = s.match(/^(\d{4})-(\d{1,2})/);                        // 2024-03
  if (m) return { year: +m[1], month: +m[2] };
  m = s.match(/^(\d{1,2})\/(\d{4})$/);                          // 03/2024
  if (m) return { year: +m[2], month: +m[1] };
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);               // 03/15/2024
  if (m) return { year: +m[3], month: +m[1] };
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  m = s.match(/^([A-Za-z]{3,})\.?\s+(\d{4})$/);                 // March 2024
  if (m) {
    const idx = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    if (idx >= 0) return { year: +m[2], month: idx + 1 };
  }
  m = s.match(/(\d{4})/);                                       // bare year
  if (m) return { year: +m[1] };
  return {};
}

// ── Application flow ─────────────────────────────────────────────────────────
export type WorkdayStep =
  | 'start-modal' | 'my-information' | 'my-experience' | 'questions'
  | 'voluntary-disclosures' | 'self-identify' | 'review' | 'unknown';

// The apply-flow URL does not change between steps (it stays .../apply/...),
// so the step has to be read off the page itself, not the location.
function stepFromText(text: string): WorkdayStep | null {
  const t = norm(text);
  if (!t) return null;
  if (t.includes('my information')) return 'my-information';
  if (t.includes('my experience')) return 'my-experience';
  if (t.includes('application question')) return 'questions';
  if (t.includes('voluntary disclosure')) return 'voluntary-disclosures';
  if (t.includes('self identify') || t.includes('self-identify')) return 'self-identify';
  if (t.includes('review')) return 'review';
  return null;
}

export function detectWorkdayStep(): WorkdayStep {
  if (document.querySelector('[data-automation-id="applyManually"]')) return 'start-modal';

  // The progress bar is the most reliable signal: it names the active step as
  // "current step N of 6\n<Step Name>". Preferred over headings because the
  // first h2 on the page is the JOB TITLE, not the step — matching on "the
  // first heading" silently mis-detects every step.
  for (const bar of Array.from(document.querySelectorAll<HTMLElement>('[role="progressbar"]'))) {
    const current = (bar.innerText || '').split('\n')
      .map(l => l.trim())
      .filter(Boolean);
    const idx = current.findIndex(l => /^current step \d+ of \d+$/i.test(l));
    if (idx >= 0) {
      const named = stepFromText(current[idx + 1] || '');
      if (named) return named;
    }
    // Some tenants put the name on the same line as "current step N of M".
    const inline = current.find(l => /current step/i.test(l));
    const fromInline = inline ? stepFromText(inline.replace(/current step \d+ of \d+/i, '')) : null;
    if (fromInline) return fromInline;
  }

  // Headings next — scan ALL of them for a known step name rather than trusting
  // whichever comes first.
  for (const h of Array.from(document.querySelectorAll<HTMLElement>('h1, h2, h3, [data-automation-id="pageHeader"]'))) {
    const named = stepFromText(h.innerText || '');
    if (named) return named;
  }

  // Structure last, for a tenant that renames or omits the headings entirely.
  if (document.getElementById('name--legalName--firstName')) return 'my-information';
  if (document.querySelector('[id^="workExperience-"], [id^="education-"]')) return 'my-experience';
  return 'unknown';
}

// Display names for the step keys above, so the sidebar can say "My Experience"
// rather than "my-experience".
const STEP_DISPLAY_NAME: Record<string, string> = {
  'start-modal':           'Start your application',
  'my-information':        'My Information',
  'my-experience':         'My Experience',
  'questions':             'Application Questions',
  'voluntary-disclosures': 'Voluntary Disclosures',
  'self-identify':         'Self Identify',
  'review':                'Review',
};

/**
 * Step name and position for the generic step watcher (see formSteps.ts).
 *
 * Workday is the best-case input for that watcher: its progress bar states the
 * position outright ("current step 2 of 6") and names the step on the next
 * line, so neither has to be inferred. Returns null off the apply flow, which
 * sends formSteps.ts back to its generic heuristics.
 */
export function workdayStepLabel(): { label: string; index: number | null; total: number | null } | null {
  if (!isWorkdayApplyFlow()) return null;

  const step = detectWorkdayStep();
  const label = STEP_DISPLAY_NAME[step] || null;

  // Position comes from the progress bar when it is present. It is absent on a
  // resumed draft, in which case the step name alone still identifies the page.
  for (const bar of Array.from(document.querySelectorAll<HTMLElement>('[role="progressbar"]'))) {
    const m = (bar.innerText || '').match(/current step (\d+) of (\d+)/i);
    if (m) {
      // Prefer the name printed next to the position over our own mapping — a
      // tenant may rename a step, and the bar is what the user is looking at.
      const lines = (bar.innerText || '').split('\n').map(l => l.trim()).filter(Boolean);
      const idx = lines.findIndex(l => /current step \d+ of \d+/i.test(l));
      const printed = idx >= 0 ? lines[idx + 1] : '';
      const named = printed && printed.length <= 60 ? printed : label;
      if (named) return { label: named, index: +m[1], total: +m[2] };
    }
  }

  return label ? { label, index: null, total: null } : null;
}

export function isWorkdayApplyFlow(): boolean {
  return isWorkdayPage() && /\/apply(\/|$)/.test(window.location.pathname);
}

// ── Filling a step ───────────────────────────────────────────────────────────
// Returned in the neutral shape content.ts already logs fields in, so the
// sidebar/Form Logs treat Workday fields like any other. `el` is handed back so
// content.ts can register a per-field Refill target against it.
export interface WorkdayFillLog {
  fieldName: string;
  fieldLabel: string;
  fieldType: string;
  filled: boolean;
  value: string | null;
  reason: string | null;
  el?: HTMLElement;
  // What we intended to write. `value` records what actually landed; `desired`
  // is what a per-field Refill should re-apply, so the refill path never has to
  // re-derive it from the resume.
  desired?: string;
}

function isInvalid(el: Element | null): boolean {
  return !!el && el.getAttribute('aria-invalid') === 'true';
}

// Writes text and confirms Workday actually accepted it. Blocks created by
// "Add Another" often ignore the first write (the component mounts after it),
// leaving a field that LOOKS filled but stays aria-invalid and blocks Save and
// Continue. A clear-then-rewrite makes React see a real transition and clears
// the error — measured to fix every roleDescription in that state on 2026-09-15.
async function commitText(el: HTMLInputElement | HTMLTextAreaElement | null, value: string): Promise<boolean> {
  if (!el || !value) return false;

  setNativeValue(el, value);
  commitBlur(el);
  await sleep(200);
  if (el.value === value && !isInvalid(el)) return true;

  // Retry once via clear-then-rewrite: a block created by "Add Another" can
  // mount after the first write and ignore it.
  setNativeValue(el, '');
  await sleep(120);
  setNativeValue(el, value);
  commitBlur(el);
  await sleep(300);
  return el.value === value && !isInvalid(el);
}

// "Add Another"/"Add" buttons carry no distinguishing id; the only stable
// discriminator is the heading of the section they sit in.
//
// Walks EVERY matching ancestor rather than only the nearest. closest() returns
// the nearest node matching any part of the selector, and Workday's uxi markup
// often wraps a button in a small aria-labelledby container holding no heading —
// in which case the nearest ancestor yields no heading, no button matches, and
// the caller drops the whole section's fill on the first iteration.
function addButtonForSection(headingText: string): HTMLElement | undefined {
  const want = norm(headingText);
  return Array.from(document.querySelectorAll<HTMLElement>('[data-automation-id="add-button"]'))
    .find(b => {
      let node: Element | null = b.parentElement;
      for (let depth = 0; depth < 10 && node && node !== document.body; depth++) {
        const heading = node.querySelector('h3,h4,legend');
        if (heading && norm(heading.textContent).includes(want)) return true;
        node = node.parentElement;
      }
      return false;
    });
}

// Returns the i-th repeating block's anchor element, clicking "Add Another"
// first if the page does not have that many blocks yet. Blocks are addressed by
// the anchor's own id (workExperience-10--, -38--, …) because Workday's block
// numbers are internal and non-sequential, never a 0..n index.
async function ensureBlock(
  anchorSelector: string,
  index: number,
  sectionHeading: string,
): Promise<HTMLInputElement | null> {
  const blocks = () => Array.from(document.querySelectorAll<HTMLInputElement>(anchorSelector))
    // error-message elements share the field id with an "error1-" prefix and
    // would otherwise be counted as extra blocks.
    .filter(el => !/^error/i.test(el.id));

  if (blocks().length <= index) {
    const add = addButtonForSection(sectionHeading);
    if (!add) return null;
    add.click();
    await sleep(1300);
  }
  return blocks()[index] || null;
}

export async function fillWorkdayMyInformation(resumeData: any): Promise<WorkdayFillLog[]> {
  const loc = resumeData?.personal?.location || {};
  const logs: WorkdayFillLog[] = [];

  const countryBtn = document.getElementById('country--country');
  const stateBtn = document.getElementById('address--countryRegion');
  if (!countryBtn && !stateBtn) return logs;

  const res = await fillWorkdayCountryAndState(loc.country, loc.state);

  if (countryBtn && loc.country) {
    logs.push({
      fieldName: 'country--country', fieldLabel: 'Country', fieldType: 'workday-select',
      filled: res.country, value: res.country ? countryBtn.innerText.trim() : null,
      reason: res.country ? null : `No option matched "${expandCountryName(loc.country)}"`,
      el: countryBtn, desired: expandCountryName(loc.country),
    });
  }
  if (stateBtn && loc.state) {
    logs.push({
      fieldName: 'address--countryRegion', fieldLabel: 'State', fieldType: 'workday-select',
      filled: res.state, value: res.state ? stateBtn.innerText.trim() : null,
      reason: res.state ? null : `No option matched "${expandStateName(loc.state)}"`,
      el: stateBtn, desired: expandStateName(loc.state),
    });
  }
  return logs;
}

export async function fillWorkdayExperience(resumeData: any): Promise<WorkdayFillLog[]> {
  const logs: WorkdayFillLog[] = [];
  const work: any[] = resumeData?.workHistory || [];
  const edu: any[] = resumeData?.education || [];

  const push = (name: string, label: string, ok: boolean, value: string | null, reason: string | null, el?: HTMLElement, desired?: string) =>
    logs.push({ fieldName: name, fieldLabel: label, fieldType: 'workday-text', filled: ok, value, reason, el, desired: desired ?? (value ?? undefined) });

  for (let i = 0; i < work.length; i++) {
    const block = await ensureBlock('[id^="workExperience-"][id$="--jobTitle"]', i, 'work experience');
    if (!block) { push(`workExperience[${i}]`, `Work experience ${i + 1}`, false, null, 'Could not add another work-experience block'); break; }
    const p = block.id.replace(/--jobTitle$/, '--');
    const w = work[i];
    const get = (f: string) => document.getElementById(p + f) as HTMLInputElement | HTMLTextAreaElement | null;

    push(p + 'jobTitle', `Job title ${i + 1}`, await commitText(get('jobTitle'), w.jobTitle), w.jobTitle, null, get('jobTitle') || undefined);
    push(p + 'companyName', `Company ${i + 1}`, await commitText(get('companyName'), w.company), w.company, null, get('companyName') || undefined);

    // location is new in the resume schema; older saved resumes will not have it
    if (w.location) {
      push(p + 'location', `Work location ${i + 1}`, await commitText(get('location'), w.location), w.location, null, get('location') || undefined);
    } else if (get('location')) {
      push(p + 'location', `Work location ${i + 1}`, false, null, 'Not in your resume — add it under Resume → Work History', get('location') || undefined);
    }

    const desc = [w.description, w.achievements].filter(Boolean).join('\n').trim();
    if (desc) push(p + 'roleDescription', `Role description ${i + 1}`, await commitText(get('roleDescription'), desc), `${desc.length} chars`, null, get('roleDescription') || undefined, desc);

    const start = parseResumeDate(w.startDate);
    const sd = setWorkdayDate(p + 'startDate', start);
    push(p + 'startDate', `Start date ${i + 1}`, sd.wrote, w.startDate, sd.wrote ? null : 'No date sections found');

    if (w.isPresent) {
      const cb = document.getElementById(p + 'currentlyWorkHere') as HTMLInputElement | null;
      if (cb && !cb.checked) { cb.click(); await sleep(300); }
      push(p + 'currentlyWorkHere', `Currently here ${i + 1}`, !!cb?.checked, 'Yes', null, cb || undefined);
    } else {
      const end = parseResumeDate(w.endDate);
      const ed = setWorkdayDate(p + 'endDate', end);
      push(p + 'endDate', `End date ${i + 1}`, ed.wrote, w.endDate, ed.wrote ? null : 'No date sections found');
    }
    await sleep(200);
  }

  for (let i = 0; i < edu.length; i++) {
    const block = await ensureBlock('[id^="education-"][id$="--school"]', i, 'education');
    if (!block) { push(`education[${i}]`, `Education ${i + 1}`, false, null, 'Could not add another education block'); break; }
    const p = block.id.replace(/--school$/, '--');
    const e = edu[i];
    const get = (f: string) => document.getElementById(p + f) as HTMLInputElement | null;

    // Degree FIRST: opening the dropdown re-renders the block and wipes text
    // fields written before it (observed live — it silently emptied School).
    const degBtn = document.getElementById(p + 'degree');
    if (degBtn && e.degree) {
      const ok = await pickWorkdayButtonSelect(degBtn, e.degree);
      logs.push({
        fieldName: p + 'degree', fieldLabel: `Degree ${i + 1}`, fieldType: 'workday-select',
        filled: ok, value: ok ? degBtn.innerText.trim() : null,
        reason: ok ? null : `No option matched "${e.degree}"`, el: degBtn, desired: e.degree,
      });
      await sleep(400);
    }

    // School / Field of Study are prompt (typeahead) widgets. On the Visa tenant
    // they reject programmatic writes AND real keystrokes — the value clears on
    // blur and the typeahead returns "No Items." Attempt anyway (other tenants
    // may differ) but report honestly rather than claiming a fill that did not
    // stick, so it shows up as needing attention.
    // commitText returns false for an empty value, so only report a "rejected"
    // reason when we actually had something to write — Field of Study is
    // optional in the resume builder and a blank one is not an error.
    for (const [key, labelText] of [['school', 'School'], ['fieldOfStudy', 'Field of study']] as const) {
      const wanted = (e as any)[key] as string | undefined;
      const el = get(key);
      if (!el) continue;
      if (!wanted) {
        push(p + key, `${labelText} ${i + 1}`, false, null,
          `Not in your resume — add it under Resume → Education`, el);
        continue;
      }
      const ok = await commitText(el, wanted);
      push(p + key, `${labelText} ${i + 1}`, ok, wanted,
        ok ? null : 'Workday typeahead rejected the value — type it yourself', el, wanted);
    }

    if (e.startDate) {
      const f = setWorkdayDate(p + 'firstYearAttended', parseResumeDate(e.startDate));
      push(p + 'firstYearAttended', `Education from ${i + 1}`, f.wrote, e.startDate, f.wrote ? null : 'No date sections found');
    } else if (document.querySelector(`input[id^="${p}firstYearAttended"]`)) {
      push(p + 'firstYearAttended', `Education from ${i + 1}`, false, null, 'Not in your resume — add a start date under Resume → Education');
    }
    const l = setWorkdayDate(p + 'lastYearAttended', parseResumeDate(e.graduationDate));
    push(p + 'lastYearAttended', `Education to ${i + 1}`, l.wrote, e.graduationDate, l.wrote ? null : 'No date sections found');
    await sleep(200);
  }

  // ── Websites ──────────────────────────────────────────────────────────────
  // One URL per row rather than the same value repeated: Workday renders each
  // website as its own required "webAddress-N--url" row, and the generic pass
  // would write an identical portfolio URL into all of them.
  const online = resumeData?.onlinePresence || {};
  const urls = [online.linkedinUrl, online.githubUrl, online.portfolioUrl]
    .map((u: string | undefined) => (u || '').trim())
    .filter(Boolean);
  const urlRows = Array.from(document.querySelectorAll<HTMLInputElement>('[id^="webAddress-"][id$="--url"]'))
    .filter(el => !/^error/i.test(el.id));

  // Unlike name/address, this is a list the candidate curates inside Workday and
  // it can legitimately hold more (or different) entries than the resume does —
  // a real application had four rows against three URLs on file. Overwriting
  // would reorder them and silently drop one, so only EMPTY rows are filled.
  // The from-scratch rule applies to fields whose truth lives in the resume, not
  // to a user-maintained list in the ATS.
  const alreadyUsed = new Set(
    urlRows.map(el => el.value.trim().toLowerCase()).filter(Boolean),
  );
  const remaining = urls.filter(u => !alreadyUsed.has(u.toLowerCase()));

  for (let i = 0; i < urlRows.length; i++) {
    const el = urlRows[i];
    if (el.value.trim()) {
      push(el.id, `Website ${i + 1}`, true, el.value.trim(), null, el, el.value.trim());
      continue;
    }
    const next = remaining.shift();
    if (next) {
      push(el.id, `Website ${i + 1}`, await commitText(el, next), next, null, el, next);
    } else {
      // Never invent a value for a required URL box — say what is missing.
      push(el.id, `Website ${i + 1}`, false, null,
        'No unused URL in your resume — add one under Resume → Online Presence, or delete this row', el);
    }
  }

  return logs;
}

// Re-applies a single Workday field, for the sidebar's per-field Refill button.
// Kept here rather than in content.ts so the button-select and commit-and-verify
// write semantics live in one place.
export async function rewriteWorkdayField(
  el: HTMLElement,
  value: string,
  kind: 'workday-select' | 'workday-text',
): Promise<boolean> {
  if (!el || !document.contains(el) || !value) return false;
  if (kind === 'workday-select') return pickWorkdayButtonSelect(el, value);
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return commitText(el, value);
  }
  return false;
}

// ── Question dropdowns (Application Questions, Disclosures, Self Identify) ───
// Every "Select One" on these steps is a <button aria-haspopup="listbox">, not a
// <select> and not an input, so none of the generic passes can see them. They
// were left to the generic pass on the assumption it handled them, and a live
// Visa Application Questions step (2026-11-02) filled zero of six dropdowns.
//
// Deciding WHAT to answer needs the resume, stored preferences and the AI —
// all of which live in content.ts — so the caller supplies that as `resolve`.
// This side only finds the questions, reads their options, and clicks.
export type WorkdayQuestionResolver = (
  question: string,
  options: string[],
) => Promise<{ keywords: string[]; reason: string } | null>;

const PLACEHOLDER = /^(select one|select|--)?$/;

// The question text for a button-select. label[for] is the normal case; the
// button's own aria-label repeats the question but appends "Select One Required",
// so it is only a fallback.
function questionTextFor(button: HTMLElement): string {
  const clean = (s: string | null | undefined) => (s || '')
    .replace(/\*/g, '')
    .replace(/\b(select one|required)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (button.id) {
    const lab = document.querySelector<HTMLElement>(`label[for="${CSS.escape(button.id)}"]`);
    if (lab && clean(lab.innerText)) return clean(lab.innerText);
  }
  const labelledBy = (button.getAttribute('aria-labelledby') || '').split(/\s+/)
    .map(id => document.getElementById(id))
    .filter((n): n is HTMLElement => !!n && n !== button && !n.contains(button))
    .map(n => clean(n.innerText))
    .filter(Boolean);
  if (labelledBy.length) return labelledBy.join(' ');

  // Nearest ancestor holding exactly this one select and a label/legend.
  let node: Element | null = button.parentElement;
  for (let depth = 0; depth < 6 && node && node !== document.body; depth++) {
    if (node.querySelectorAll('button[aria-haspopup="listbox"]').length > 1) break;
    const lab = node.querySelector<HTMLElement>('label, legend');
    if (lab && clean(lab.innerText)) return clean(lab.innerText);
    node = node.parentElement;
  }
  return clean(button.getAttribute('aria-label'));
}

// Opens the button's listbox, reads its option labels, and closes it again.
async function readButtonSelectOptions(button: HTMLElement): Promise<string[]> {
  if (button.getAttribute('aria-expanded') !== 'true') {
    button.click();
    await sleep(700);
  }
  const listId = button.getAttribute('aria-controls');
  const list = listId ? document.getElementById(listId) : null;
  const options = list
    ? Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'))
        .map(o => o.innerText.trim())
        .filter(t => t && !PLACEHOLDER.test(norm(t)))
    : [];
  if (button.getAttribute('aria-expanded') === 'true') {
    button.click();
    await sleep(300);
  }
  return options;
}

export async function fillWorkdayQuestionSelects(resolve: WorkdayQuestionResolver): Promise<WorkdayFillLog[]> {
  const logs: WorkdayFillLog[] = [];
  const buttons = Array.from(document.querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]'))
    .filter(b => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      // Phone country-code pill and the address cascade are owned elsewhere.
      if (/^(country|address|phoneNumber)--/.test(b.id)) return false;
      // Only empty ones: never overwrite an answer the user already chose.
      return PLACEHOLDER.test(norm(b.innerText));
    });

  for (const button of buttons) {
    const question = questionTextFor(button);
    if (!question) continue;

    const options = await readButtonSelectOptions(button);
    if (!options.length) {
      logs.push({
        fieldName: button.id, fieldLabel: question.slice(0, 80), fieldType: 'workday-select',
        filled: false, value: null, reason: 'Could not open this dropdown', el: button,
      });
      continue;
    }

    const decision = await resolve(question, options);
    if (!decision) {
      logs.push({
        fieldName: button.id, fieldLabel: question.slice(0, 80), fieldType: 'workday-select',
        filled: false, value: null, reason: 'No stored answer for this question — choose it yourself', el: button,
      });
      continue;
    }

    let ok = false;
    for (const kw of decision.keywords) {
      ok = await pickWorkdayButtonSelect(button, kw);
      if (ok) break;
    }
    const chosen = ok ? button.innerText.trim() : null;
    logs.push({
      fieldName: button.id, fieldLabel: question.slice(0, 80), fieldType: 'workday-select',
      filled: ok, value: chosen,
      reason: ok ? decision.reason : `No option matched (${decision.keywords.join(', ')}) among: ${options.join(' / ')}`,
      el: button, desired: chosen || undefined,
    });
  }
  return logs;
}

// Single entry point content.ts calls. Dispatches on whichever step the user is
// actually looking at — they may have arrived by any route (Autofill with
// Resume, Apply Manually, Use My Last Application, or a resumed draft), so
// nothing here assumes this extension drove the entry modal.
export async function fillWorkdayApplication(
  resumeData: any,
  resolveQuestion?: WorkdayQuestionResolver,
): Promise<WorkdayFillLog[]> {
  let step = detectWorkdayStep();

  if (step === 'start-modal') {
    await chooseApplyManually();
    step = detectWorkdayStep();
  }

  switch (step) {
    case 'my-information': return fillWorkdayMyInformation(resumeData);
    case 'my-experience': return fillWorkdayExperience(resumeData);
    // Their dropdowns are button-selects the generic pass cannot see; any plain
    // text/textarea questions on these steps are still left to the generic and
    // AI passes.
    case 'questions':
    case 'voluntary-disclosures':
    case 'self-identify':
      return resolveQuestion ? fillWorkdayQuestionSelects(resolveQuestion) : [];
    // Review must never be auto-filled or advanced.
    default: return [];
  }
}

// The "Start Your Application" modal. Never picks Autofill with Resume:
// Workday's own resume parser mangles dates and role-description formatting
// (reported by the user from real applications), and it is precisely the work
// this extension does itself. Apply Manually gives a clean form to fill.
export async function chooseApplyManually(): Promise<boolean> {
  const manual = document.querySelector<HTMLElement>('[data-automation-id="applyManually"]');
  if (!manual) return false;
  manual.click();
  await sleep(2500);
  return true;
}
