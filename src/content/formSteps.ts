// Multi-page / multi-step application detection.
//
// Most real applications are wizards: Workday has six steps, Greenhouse and
// SmartRecruiters split long applications over several pages, iCIMS paginates
// almost everything. Until now a "fill" was a one-shot action anchored to
// whatever happened to be on screen when the user pressed the button — advance a
// step and the extension had no idea anything had changed. The sidebar kept
// showing the previous page's results and the only re-trigger, "Refill", is
// named and documented for re-running the SAME page.
//
// This module answers one question continuously: *is the form in front of us
// still the one we last looked at?* It is deliberately ATS-agnostic. The one
// platform-specific bit — Workday's progress bar and step names — is injected
// from content.ts via registerStepLabelProvider(), so nothing here has to know
// what Workday is.
//
// Two things make this harder than watching the URL:
//   1. Wizard steps usually do NOT change the URL. Workday stays on
//      /apply/applyManually from step 1 to step 6.
//   2. React re-renders constantly, so "the DOM changed" is not a signal.
// So a step is identified by a *signature* — a human-readable step label when
// the page exposes one, and otherwise a fingerprint of which fields exist — and
// a change only counts once the DOM has gone quiet.

import { logger } from '../utils/logger';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface StepLabel {
  label: string;
  index: number | null;
  total: number | null;
}

export interface StepDescriptor {
  /** Stable identity for this step. Same step revisited → same key. */
  key: string;
  /** Display name: "My Experience", "Step 2", "Application form". */
  label: string;
  index: number | null;
  total: number | null;
  /** Fillable controls currently on the page. */
  fieldCount: number;
  /** True when the step has a file input that has no file in it yet. */
  needsResumeUpload: boolean;
}

// ── Configuration ─────────────────────────────────────────────────────────────

// A step has to carry at least this many fillable controls before it counts as a
// real page. Below it we are almost certainly looking at a spinner, a modal, or
// a "your application was received" screen.
const MIN_STEP_FIELDS = 2;

// How long the DOM has to stay quiet before a mutation is treated as a finished
// render. Workday's step transitions paint in several bursts; 800ms was chosen
// to sit comfortably past that without making the prompt feel laggy.
const SETTLE_MS = 800;

// Below this Jaccard similarity between two field fingerprints, the form is
// considered to be a different page. Only used when the page exposes no step
// label of its own — a label, when present, is far more reliable.
const DIFFERENT_PAGE_SIMILARITY = 0.5;

const FILLABLE_SELECTOR =
  'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=search]), textarea, select, [role="combobox"], button[aria-haspopup="listbox"]';

// ── Injected platform hook ────────────────────────────────────────────────────

let labelProvider: (() => StepLabel | null) | null = null;

/**
 * Lets a platform module supply the step name directly. Used for Workday, whose
 * progress bar names the active step precisely ("current step 2 of 6 / My
 * Experience") — far better than anything the generic heuristics below can
 * infer. Returning null falls through to the generic path.
 */
export function registerStepLabelProvider(fn: () => StepLabel | null): void {
  labelProvider = fn;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h) + s.charCodeAt(i);
    h = h & h;
  }
  return (h >>> 0).toString(36);
}

function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function visible(el: Element): boolean {
  const he = el as HTMLElement;
  if (!he.getClientRects || he.getClientRects().length === 0) return false;
  if (he.getAttribute('aria-hidden') === 'true') return false;
  return true;
}

// ── Generic step-label heuristics ─────────────────────────────────────────────

// "Step 2 of 6", "2 / 6", "Page 2 of 4" — wizards write their position in the
// flow a dozen different ways. Pull whatever numbers are there.
function parsePosition(text: string): { index: number | null; total: number | null } {
  const t = norm(text);
  let m = t.match(/\b(?:step|page)\s+(\d+)\s*(?:of|\/)\s*(\d+)/i);
  if (m) return { index: +m[1], total: +m[2] };
  m = t.match(/\b(\d+)\s*(?:of|\/)\s*(\d+)\b/);
  if (m) return { index: +m[1], total: +m[2] };
  m = t.match(/\b(?:step|page)\s+(\d+)\b/i);
  if (m) return { index: +m[1], total: null };
  return { index: null, total: null };
}

// Strips the position out of a label so "Step 2 of 6: Your Experience" becomes
// "Your Experience" — the position travels in its own fields.
function stripPosition(text: string): string {
  return norm(
    text
      .replace(/\b(?:step|page)\s+\d+\s*(?:of|\/)\s*\d+\b/gi, '')
      .replace(/\b(?:step|page)\s+\d+\b/gi, '')
      .replace(/^[\s:·—–-]+|[\s:·—–-]+$/g, '')
  );
}

// Where an element sits among its visible siblings, which is how a stepper that
// prints no numbers still tells you it's on step 2 of 3. Only meaningful when
// the siblings look like a list of peers, so a lone marked element in a plain
// wrapper reports nothing rather than "step 1 of 1".
function siblingPosition(el: Element): { index: number | null; total: number | null } {
  const parent = el.parentElement;
  if (!parent) return { index: null, total: null };
  const sibs = Array.from(parent.children).filter(c => c.tagName === el.tagName && visible(c));
  if (sibs.length < 2) return { index: null, total: null };
  const i = sibs.indexOf(el);
  return i < 0 ? { index: null, total: null } : { index: i + 1, total: sibs.length };
}

// A step name is short. Anything long is a paragraph, a job description, or the
// whole page's text content swept up by a too-greedy selector.
function plausibleStepLabel(text: string): boolean {
  const t = norm(text);
  return t.length > 0 && t.length <= 60 && !/\n/.test(t);
}

/**
 * The generic path: find the wizard's own "you are here" marker. Ordered by how
 * much the page is actually telling us, strongest first.
 */
function genericStepLabel(): StepLabel | null {
  // 1. ARIA's own answer. aria-current="step" exists precisely to mark this.
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[aria-current="step"], [aria-current="page"]'))) {
    if (!visible(el)) continue;
    const raw = norm(el.innerText || el.getAttribute('aria-label') || '');
    const label = stripPosition(raw);
    if (plausibleStepLabel(label)) {
      const pos = parsePosition(raw);
      // Most steppers state the position only through structure — the marked
      // item is the Nth of its siblings — so fall back to counting.
      const sibs = siblingPosition(el);
      return {
        label,
        index: pos.index ?? sibs.index,
        total: pos.total ?? sibs.total,
      };
    }
  }

  // 2. A progressbar that names where it is. Workday's does; so do several
  //    other wizards. Read the position off the ARIA values when the text
  //    doesn't spell it out.
  for (const bar of Array.from(document.querySelectorAll<HTMLElement>('[role="progressbar"]'))) {
    if (!visible(bar)) continue;
    const raw = norm(bar.innerText || '');
    const pos = parsePosition(raw);
    const now = Number(bar.getAttribute('aria-valuenow'));
    const max = Number(bar.getAttribute('aria-valuemax'));
    const label = stripPosition(raw);
    const index = pos.index ?? (Number.isFinite(now) && now > 0 ? now : null);
    const total = pos.total ?? (Number.isFinite(max) && max > 0 ? max : null);
    if (plausibleStepLabel(label)) return { label, index, total };
    if (index !== null) return { label: `Step ${index}`, index, total };
  }

  // 3. A stepper list with an active item. Class names vary wildly between
  //    frameworks, so match the common ones rather than any one library's.
  const activeItem = Array.from(
    document.querySelectorAll<HTMLElement>(
      'li[aria-selected="true"], li.active, li.current, li.is-active, ' +
      '[class*="step"][class*="active"], [class*="Step"][class*="active"], [data-state="active"]'
    )
  ).find(el => visible(el) && plausibleStepLabel(stripPosition(el.innerText || '')));
  if (activeItem) {
    const raw = norm(activeItem.innerText || '');
    const pos = parsePosition(raw);
    const sibs = siblingPosition(activeItem);
    return {
      label: stripPosition(raw),
      index: pos.index ?? sibs.index,
      total: pos.total ?? sibs.total,
    };
  }

  // 4. A heading that sits inside the form itself. A heading outside the form is
  //    usually the job title, which is constant across every step and would make
  //    the whole flow look like one page.
  const form = document.querySelector('form');
  if (form) {
    for (const h of Array.from(form.querySelectorAll<HTMLElement>('h1, h2, h3, legend'))) {
      if (!visible(h)) continue;
      const label = stripPosition(h.innerText || '');
      if (plausibleStepLabel(label)) {
        const pos = parsePosition(h.innerText || '');
        return { label, index: pos.index, total: pos.total };
      }
    }
  }

  return null;
}

// ── Field fingerprint ─────────────────────────────────────────────────────────

// Identity of one control, stable across re-renders. Digits are collapsed
// because repeating sections number their blocks dynamically — Workday's ids run
// workExperience-10--jobTitle, -38--, -55-- with no pattern, and a plain id
// comparison would call every re-render a new page.
function fieldKey(el: Element): string {
  const id = el.getAttribute('id') || '';
  const name = el.getAttribute('name') || '';
  const auto = el.getAttribute('data-automation-id') || '';
  const aria = el.getAttribute('aria-label') || '';
  const raw = (id || name || auto || aria || el.tagName).toLowerCase();
  return raw.replace(/\d+/g, '#');
}

function fingerprint(): Set<string> {
  const out = new Set<string>();
  for (const el of Array.from(document.querySelectorAll(FILLABLE_SELECTOR))) {
    if (!visible(el)) continue;
    out.add(fieldKey(el));
  }
  return out;
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const k of a) if (b.has(k)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 1 : shared / union;
}

// ── Descriptor ────────────────────────────────────────────────────────────────

function countFillable(): number {
  return Array.from(document.querySelectorAll(FILLABLE_SELECTOR)).filter(visible).length;
}

// A file input with nothing in it — the signal that this particular step is the
// one wanting the resume. Workday asks for it on My Experience, not on step 1,
// so "attach the PDF" cannot be a property of the fill as a whole.
function hasEmptyFileInput(): boolean {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .some(el => !el.disabled && (!el.files || el.files.length === 0));
}

let lastFingerprint: Set<string> | null = null;
let lastDescriptor: StepDescriptor | null = null;

/**
 * Describes the form currently on screen, or null when there isn't one worth
 * filling. Safe to call at any time — it reads the DOM and nothing else.
 */
export function describeCurrentStep(): StepDescriptor | null {
  const fieldCount = countFillable();
  if (fieldCount < MIN_STEP_FIELDS) return null;

  const named = labelProvider?.() ?? genericStepLabel();
  const route = location.pathname + location.search;

  let key: string;
  let label: string;
  if (named) {
    // A named step is its own identity. The URL is included so the same step
    // name on a different posting isn't mistaken for a revisit.
    key = `${route}::${named.label.toLowerCase()}`;
    label = named.label;
  } else {
    // No wizard markers: fall back to what the form is made of.
    const fp = fingerprint();
    key = `${route}::fp:${hash(Array.from(fp).sort().join('|'))}`;
    label = document.querySelector('form') ? 'Application form' : 'This page';
  }

  return {
    key,
    label,
    index: named?.index ?? null,
    total: named?.total ?? null,
    fieldCount,
    needsResumeUpload: hasEmptyFileInput(),
  };
}

// ── Watcher ───────────────────────────────────────────────────────────────────

let watching = false;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let paused = false;

/**
 * Suspends change detection. A fill rewrites large parts of the form and
 * Workday re-renders whole blocks in response, which would otherwise read as a
 * page change the moment we finish filling one.
 */
export function pauseStepWatch(): void {
  paused = true;
  if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
}

/**
 * Resumes detection and re-syncs the baseline to whatever is on screen now, so
 * the fill's own DOM changes never surface as "a new page appeared".
 */
export function resumeStepWatch(): void {
  paused = false;
  const now = describeCurrentStep();
  if (now) {
    lastDescriptor = now;
    lastFingerprint = fingerprint();
  }
}

function evaluate(onChange: (next: StepDescriptor, prev: StepDescriptor | null) => void): void {
  if (paused) return;

  const next = describeCurrentStep();
  if (!next) return;

  const prev = lastDescriptor;
  const nextFp = fingerprint();

  if (!prev) {
    lastDescriptor = next;
    lastFingerprint = nextFp;
    return; // first sighting is the baseline, not a change
  }

  let changed = next.key !== prev.key;

  // When neither page exposed a step name, both keys are fingerprint hashes and
  // any added field flips the key — clicking "Add Another" on a repeating
  // section would read as a new page. Require the form to be substantially
  // different before believing it.
  if (changed && next.key.includes('::fp:') && prev.key.includes('::fp:') && lastFingerprint) {
    if (similarity(lastFingerprint, nextFp) >= DIFFERENT_PAGE_SIMILARITY) changed = false;
  }

  lastDescriptor = next;
  lastFingerprint = nextFp;

  if (changed) {
    logger.info(`Step change: "${prev.label}" → "${next.label}" (${next.fieldCount} fields)`);
    onChange(next, prev);
  }
}

/**
 * Starts watching for step changes. Idempotent.
 *
 * Deliberately event-driven rather than polled: a MutationObserver on <body>
 * costs nothing while the page is idle, and our own injected UI lives on
 * <html> (sidebar host, field-fix overlay), so it never triggers itself.
 */
export function startStepWatcher(onChange: (next: StepDescriptor, prev: StepDescriptor | null) => void): void {
  if (watching) return;
  watching = true;

  const schedule = () => {
    if (paused) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { settleTimer = null; evaluate(onChange); }, SETTLE_MS);
  };

  // Baseline once the page has stopped moving.
  setTimeout(() => evaluate(onChange), SETTLE_MS);

  const observer = new MutationObserver(schedule);
  const attach = () => {
    if (document.body) observer.observe(document.body, { childList: true, subtree: true });
    else setTimeout(attach, 200);
  };
  attach();

  // SPA routing. pushState/replaceState fire no event of their own, so wrap
  // them — some wizards do change the URL and reaching the check a beat earlier
  // makes the prompt feel immediate.
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method];
    history[method] = function (this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args);
      schedule();
      return result;
    };
  }
  window.addEventListener('popstate', schedule);
  window.addEventListener('hashchange', schedule);
}
