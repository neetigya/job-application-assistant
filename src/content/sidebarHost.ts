// Sidebar host — runs in content script (all frames), but builds/manages the iframe
// only in the top frame. Child frames capture via background relay.

const SIDEBAR_WIDTH = 390;
const MSG_DOWN = 'JAE_SIDEBAR';      // host  → sidebar iframe
const MSG_UP   = 'JAE_SIDEBAR_REQ';  // sidebar → host

export interface JDEntry {
  id:             string;
  jobTitle:       string;
  company:        string;
  jobDescription: string;
  sourceUrl:      string | null;
  addedAt:        number;
}

const JD_HISTORY_KEY = 'jae_jd_history';   // chrome.storage.local  — persists across restarts
const JD_ACTIVE_KEY  = 'jae_active_jd_id'; // chrome.storage.session — cleared on browser close
const JD_MAX = 10;

// Module state (top frame only)
let jdHistory: JDEntry[]      = [];
let activeJdId: string | null = null;
let sidebarIframe: HTMLIFrameElement | null = null;
let sidebarReady   = false;
let sidebarVisible = false;
let pendingMsgs: Array<{ action: string; data?: unknown }> = [];
let pushActive     = false;
let jobDataGetter: (() => { title?: string; company?: string } | null) | null = null;

// ── Helpers ───────────────────────────────────────────────────────────────────

function hashJD(text: string): string {
  let h = 5381;
  const len = Math.min(text.length, 3000);
  for (let i = 0; i < len; i++) {
    h = ((h << 5) + h) + text.charCodeAt(i);
    h = h & h;
  }
  return (h >>> 0).toString(36);
}

// ── Storage ───────────────────────────────────────────────────────────────────

async function loadJDState(): Promise<void> {
  const local = await new Promise<any>(r => chrome.storage.local.get([JD_HISTORY_KEY], r));
  jdHistory = (local[JD_HISTORY_KEY] as JDEntry[]) ?? [];
  try {
    const session = await new Promise<any>(r => chrome.storage.session.get([JD_ACTIVE_KEY], r));
    activeJdId = session[JD_ACTIVE_KEY] ?? null;
  } catch {
    activeJdId = null;
  }
}

function saveHistory(): void {
  chrome.storage.local.set({ [JD_HISTORY_KEY]: jdHistory });
}

function saveActiveId(): void {
  try {
    chrome.storage.session.set({ [JD_ACTIVE_KEY]: activeJdId });
  } catch {}
}

function addToHistory(text: string): void {
  const id = hashJD(text);
  const existingIdx = jdHistory.findIndex(e => e.id === id);
  let entry: JDEntry;
  if (existingIdx >= 0) {
    // Duplicate — move to top and refresh timestamp
    [entry] = jdHistory.splice(existingIdx, 1);
    entry.addedAt = Date.now();
  } else {
    entry = {
      id,
      jobTitle:       '',
      company:        '',
      jobDescription: text,
      sourceUrl:      window.location.href,
      addedAt:        Date.now(),
    };
    if (jobDataGetter) {
      const jd = jobDataGetter();
      if (jd?.title)   entry.jobTitle = jd.title;
      if (jd?.company) entry.company  = jd.company;
    }
  }
  jdHistory.unshift(entry);
  if (jdHistory.length > JD_MAX) jdHistory = jdHistory.slice(0, JD_MAX);
  saveHistory();
}

// ── Iframe lifecycle ──────────────────────────────────────────────────────────

function buildSidebar(): void {
  if (document.getElementById('__jae-sidebar-root')) return;

  const root = document.createElement('div');
  root.id = '__jae-sidebar-root';
  root.style.cssText = [
    'position:fixed', 'top:0',
    `right:-${SIDEBAR_WIDTH + 10}px`,
    `width:${SIDEBAR_WIDTH}px`,
    'height:100%',
    'z-index:2147483647',
    'transition:right 0.28s cubic-bezier(0.4,0,0.2,1)',
    'overflow:hidden',
    'box-shadow:-4px 0 24px rgba(0,0,0,.18)',
  ].join(';');

  const iframe = document.createElement('iframe');
  iframe.src = chrome.runtime.getURL('sidebar/sidebar.html');
  iframe.style.cssText = 'width:100%;height:100%;border:none;display:block;background:#f7f8fa;';
  iframe.allow = 'clipboard-write';

  root.appendChild(iframe);
  document.documentElement.appendChild(root);
  sidebarIframe = iframe;
}

export function showSidebar(): void {
  if (window !== window.top) return;
  buildSidebar();
  const root = document.getElementById('__jae-sidebar-root') as HTMLElement | null;
  if (!root) return;
  if (!pushActive) {
    document.documentElement.style.marginRight = `${SIDEBAR_WIDTH}px`;
    document.documentElement.style.transition = 'margin-right 0.28s cubic-bezier(0.4,0,0.2,1)';
    pushActive = true;
  }
  requestAnimationFrame(() => { root.style.right = '0px'; });
  sidebarVisible = true;
}

export function hideSidebar(): void {
  if (window !== window.top) return;
  const root = document.getElementById('__jae-sidebar-root') as HTMLElement | null;
  if (!root) return;
  root.style.right = `-${SIDEBAR_WIDTH + 10}px`;
  sidebarVisible = false;
  if (pushActive) {
    document.documentElement.style.marginRight = '';
    pushActive = false;
  }
}

// ── On-page "new step" prompt ────────────────────────────────────────────────
// Shown only when the sidebar is closed. A step change is worth surfacing
// wherever the user is looking, but a panel sliding open on its own while
// someone is mid-sentence in a text box is not acceptable — so this is a small
// pill they can act on, ignore, or dismiss.
//
// Styles are inline and self-contained: this element is injected into a page we
// don't control, so it can't rely on a stylesheet, and it hangs off
// documentElement rather than body so a framework re-rendering the app doesn't
// take it with it.

const STEP_PROMPT_ID = '__jae-step-prompt';
const STEP_PROMPT_TIMEOUT_MS = 15000;
let promptedStepKeys = new Set<string>();
let stepPromptTimer: ReturnType<typeof setTimeout> | null = null;

export function dismissStepPrompt(): void {
  document.getElementById(STEP_PROMPT_ID)?.remove();
  if (stepPromptTimer) { clearTimeout(stepPromptTimer); stepPromptTimer = null; }
}

function showStepPrompt(stepKey: string, stepLabel: string, needsResumeUpload: boolean): void {
  if (window !== window.top) return;
  // One prompt per step. Re-announcing the same page every time the framework
  // re-renders would be worse than not prompting at all.
  if (stepKey && promptedStepKeys.has(stepKey)) return;
  if (stepKey) promptedStepKeys.add(stepKey);

  dismissStepPrompt();

  const box = document.createElement('div');
  box.id = STEP_PROMPT_ID;
  box.style.cssText = [
    'position:fixed', 'right:20px', 'bottom:20px', 'z-index:2147483646',
    'background:#1f2430', 'color:#f3f4f6',
    'font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif',
    'padding:12px 14px', 'border-radius:12px',
    'box-shadow:0 8px 28px rgba(0,0,0,.32)',
    'display:flex', 'align-items:center', 'gap:12px',
    'max-width:360px',
  ].join(';');

  const text = document.createElement('div');
  text.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0';
  const eyebrow = document.createElement('span');
  eyebrow.textContent = 'New application page';
  eyebrow.style.cssText = 'font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:#9aa3b2';
  const title = document.createElement('span');
  title.textContent = stepLabel;
  title.style.cssText = 'font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
  text.appendChild(eyebrow);
  text.appendChild(title);

  const fillBtn = document.createElement('button');
  fillBtn.type = 'button';
  fillBtn.textContent = 'Fill this page';
  fillBtn.style.cssText = [
    'background:#4f46e5', 'color:#fff', 'border:none', 'cursor:pointer',
    'padding:7px 12px', 'border-radius:8px', 'font:600 13px/1 inherit',
    'white-space:nowrap', 'flex:none',
  ].join(';');
  fillBtn.addEventListener('click', () => {
    dismissStepPrompt();
    showSidebar();
    // Same rule as the sidebar's own button: re-attach the resume PDF only when
    // THIS step is asking for one. Workday wants it on My Experience and nowhere
    // else, and re-attaching on a step that doesn't want it can re-trigger the
    // site's own resume-parsing autofill over fields we just wrote.
    requestFill({ attachPdf: needsResumeUpload });
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = '✕';
  closeBtn.setAttribute('aria-label', 'Dismiss');
  closeBtn.style.cssText = [
    'background:none', 'border:none', 'color:#9aa3b2', 'cursor:pointer',
    'font-size:14px', 'line-height:1', 'padding:4px', 'flex:none',
  ].join(';');
  closeBtn.addEventListener('click', dismissStepPrompt);

  box.appendChild(text);
  box.appendChild(fillBtn);
  box.appendChild(closeBtn);
  document.documentElement.appendChild(box);

  stepPromptTimer = setTimeout(dismissStepPrompt, STEP_PROMPT_TIMEOUT_MS);
}

// ── Messaging ─────────────────────────────────────────────────────────────────

export function postToSidebar(action: string, data?: unknown): void {
  if (!sidebarReady) {
    pendingMsgs.push({ action, data });
    buildSidebar();
    return;
  }
  sidebarIframe?.contentWindow?.postMessage({ type: MSG_DOWN, action, data }, '*');
}

function deliverPending(): void {
  const batch = pendingMsgs.splice(0);
  for (const m of batch) {
    sidebarIframe?.contentWindow?.postMessage({ type: MSG_DOWN, action: m.action, data: m.data }, '*');
  }
}

// ── Cross-frame dispatch ──────────────────────────────────────────────────────

// Hands a message to the background script, which re-sends it to every frame of
// this tab (chrome.tabs.sendMessage with no frameId fans out to all of them).
// Only CHILD frames need this — see localFill below.
function broadcastToFrames(msg: Record<string, unknown>): void {
  chrome.runtime.sendMessage({ ...msg, excludeTop: true }, () => chrome.runtime.lastError /* consume */);
}

// The fill lives in the same content script bundle as this file, so in the top
// frame a sidebar click can call it directly instead of going out to the
// background service worker and back. content.ts registers these at startup.
//
// This is not just a shortcut. The relay round-trip is the one link in the chain
// with no error path: chrome.runtime.sendMessage's callback exists purely to
// consume lastError, so a service worker that failed to wake, or an extension
// context invalidated by a reload while the tab stayed open, makes the button do
// nothing at all with nothing logged. Calling in-process removes that failure
// mode for the common case where the form is in the top document.
interface LocalFillHandlers {
  fill:        (opts: { attachPdf?: boolean; jobData?: any }) => void;
  reupload:    () => void;
  refillField: (id: unknown) => void;
}
let localHandlers: LocalFillHandlers | null = null;

export function setLocalFillHandlers(handlers: LocalFillHandlers): void {
  localHandlers = handlers;
}

// Every path that starts a whole-page fill goes through here — the sidebar's
// buttons and the on-page step prompt alike — so they cannot drift apart.
function requestFill(opts: { attachPdf: boolean }): void {
  const jobData = activeJobData();
  localHandlers?.fill({ attachPdf: opts.attachPdf, jobData });
  broadcastToFrames({ action: 'jae_fill_broadcast', attachPdf: opts.attachPdf, jobData });
}

// The job context a fill should run against. The JD the user explicitly captured
// into the sidebar wins over whatever we scraped off the page — and it is the only
// source available at all for a frame that cannot see the posting, which is the
// normal case for an embedded ATS: the Greenhouse iframe holds the form, while the
// description sits out in the host page.
function activeJobData(): { title?: string; company?: string; description?: string } | null {
  const scraped = jobDataGetter?.() as { title?: string; company?: string; description?: string } | null;
  const active = activeJdId ? jdHistory.find(e => e.id === activeJdId) : undefined;
  if (!active && !scraped) return null;
  return {
    title:       active?.jobTitle || scraped?.title || '',
    company:     active?.company  || scraped?.company || '',
    description: active?.jobDescription || scraped?.description || '',
  };
}

// ── Capture actions (top frame only) ─────────────────────────────────────────

export function captureAsJD(text: string): void {
  if (window !== window.top) return;
  addToHistory(text);
  showSidebar();
  postToSidebar('historyUpdated', { history: jdHistory, activeJdId });
}

export function captureAsQuestion(text: string): void {
  if (window !== window.top) return;
  showSidebar();
  postToSidebar('setQuestion', { text });
}

// ── Message listeners (top frame only) ───────────────────────────────────────

function initListeners(): void {
  window.addEventListener('message', (e: MessageEvent) => {
    // Fill progress streamed from content.ts via window.top.postMessage
    if (e.data?.__jae_fill === true) {
      const { type } = e.data as { type: string };
      if (type === 'start') {
        showSidebar();
        dismissStepPrompt();
        postToSidebar('fillStart', e.data);
      } else if (type === 'step') {
        // The application moved to a new page. Tell the sidebar either way; if it
        // isn't on screen the user would otherwise never find out, so an
        // unobtrusive on-page prompt takes its place.
        postToSidebar('stepChange', e.data);
        const d = e.data as { stepKey?: string; stepLabel?: string; alreadyFilled?: boolean; needsResumeUpload?: boolean };
        if (!sidebarVisible && !d.alreadyFilled) {
          showStepPrompt(d.stepKey || '', d.stepLabel || 'this page', !!d.needsResumeUpload);
        }
      } else if (type === 'field' || type === 'ai_thinking' || type === 'pdf' || type === 'field_update') {
        postToSidebar('fillProgress', e.data);
      } else if (type === 'complete') {
        postToSidebar('fillComplete', e.data);
      }
      return;
    }

    if (e.data?.type !== MSG_UP) return;
    const { action, data, reqId } = e.data as { action: string; data: any; reqId?: number };

    if (action === 'sidebarReady') {
      sidebarReady = true;
      deliverPending();
      postToSidebar('init', { history: jdHistory, activeJdId, url: window.location.href });
      return;
    }
    if (action === 'hideSidebar') { hideSidebar(); return; }
    // Fill / Reupload / Refill all go out to EVERY frame in the tab via the
    // background relay, not as a window CustomEvent. A CustomEvent cannot cross a
    // frame boundary, so the old dispatch only ever reached the top document —
    // which meant an ATS embedded in an iframe (MongoDB's #grnhse_iframe holding
    // the whole Greenhouse form, for one) was never filled at all. Each frame
    // decides for itself whether it holds the form; see isFillableFrame in
    // content.ts. Refill is safe to broadcast because the per-field registry lives
    // in whichever frame did the filling — other frames simply don't know the id.
    if (action === 'triggerFill') {
      requestFill({ attachPdf: (data as any)?.attachPdf !== false });
      return;
    }
    if (action === 'triggerReupload') {
      localHandlers?.reupload();
      broadcastToFrames({ action: 'jae_reupload_broadcast' });
      return;
    }
    if (action === 'refillField') {
      localHandlers?.refillField((data as any)?.id);
      broadcastToFrames({ action: 'jae_refill_broadcast', id: (data as any)?.id });
      return;
    }

    if (action === 'selectJd') {
      const id = (data as any)?.id as string;
      if (id && jdHistory.some(e => e.id === id)) {
        activeJdId = id;
        saveActiveId();
        postToSidebar('historyUpdated', { history: jdHistory, activeJdId });
      }
      return;
    }
    if (action === 'deselectJd') {
      activeJdId = null;
      saveActiveId();
      postToSidebar('historyUpdated', { history: jdHistory, activeJdId });
      return;
    }
    if (action === 'removeJd') {
      const id = (data as any)?.id as string;
      jdHistory = jdHistory.filter(e => e.id !== id);
      if (activeJdId === id) {
        activeJdId = null;
        saveActiveId();
      }
      saveHistory();
      postToSidebar('historyUpdated', { history: jdHistory, activeJdId });
      return;
    }

    // Any other action = API request → relay to background
    chrome.runtime.sendMessage({ action, ...(data as object || {}) }, (response) => {
      sidebarIframe?.contentWindow?.postMessage(
        { type: MSG_DOWN, action: 'response', reqId, data: response }, '*'
      );
    });
  });

  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (window !== window.top) return;

    if (request.action === 'jae_capture_jd') {
      captureAsJD(request.text || '');
      sendResponse({ ok: true });
      return;
    }
    if (request.action === 'jae_capture_question') {
      captureAsQuestion(request.text || '');
      sendResponse({ ok: true });
      return;
    }
    if (request.action === 'jae_open_sidebar') {
      showSidebar();
      if (sidebarReady) postToSidebar('init', { history: jdHistory, activeJdId, url: window.location.href });
      sendResponse({ ok: true });
      return;
    }
    if (request.action === 'jae_sidebar_show_explain') {
      showSidebar();
      postToSidebar('showExplain', request.result);
      sendResponse({ ok: true });
      return;
    }
  });
}

// ── Init (called from content.ts) ─────────────────────────────────────────────

export async function initSidebarHost(
  getJobData: () => { title?: string; company?: string } | null
): Promise<void> {
  if (window !== window.top) return;
  jobDataGetter = getJobData;
  await loadJDState();
  initListeners();
}
