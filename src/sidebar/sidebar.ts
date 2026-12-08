// Sidebar page — runs inside the injected iframe.
// All Claude API calls go via postMessage to the content script → background.
// Never calls the Claude API directly.

import { buildLetterHeader, buildFullLetterText, buildLetterPdf, coverLetterFilename } from '../utils/coverLetterFile';

const MSG_DOWN = 'JAE_SIDEBAR';
const MSG_UP   = 'JAE_SIDEBAR_REQ';

interface JDEntry {
  id:             string;
  jobTitle:       string;
  company:        string;
  jobDescription: string;
  sourceUrl:      string | null;
  addedAt:        number;
}

// ── State ─────────────────────────────────────────────────────────────────────
let jdHistory: JDEntry[]      = [];
let activeJdId: string | null = null;
let hasResume  = false;
let resumeText = '';
let resumeData: any = null; // raw stored resume, for the cover letter file header
let currentPageUrl = '';
let reqCounter = 0;
let pendingReqId: number | null = null;

function getActiveEntry(): JDEntry | null {
  return activeJdId ? (jdHistory.find(e => e.id === activeJdId) ?? null) : null;
}

function jdEntryLabel(e: JDEntry): string {
  if (e.jobTitle && e.company) return `${e.jobTitle} — ${e.company}`;
  if (e.jobTitle) return e.jobTitle;
  if (e.company)  return e.company;
  if (e.sourceUrl) {
    try { return new URL(e.sourceUrl).hostname; } catch {}
  }
  return 'Untitled';
}

// ── Resume formatter (mirrors popup.ts; sidebar is self-contained) ────────────
function formatResume(resume: any): string {
  if (!resume?.personal) return '';
  const lines: string[] = [];
  const p = resume.personal;
  const name = p.preferredName
    ? `${p.firstName} "${p.preferredName}" ${p.lastName}`
    : `${p.firstName} ${p.lastName}`;
  lines.push('=== PERSONAL INFORMATION ===');
  lines.push(`Name: ${name}`, `Email: ${p.email}`, `Phone: ${p.phone}`);
  const loc = typeof p.location === 'object'
    ? [p.location.city, p.location.state, p.location.country].filter(Boolean).join(', ')
    : (p.location || '');
  if (loc) lines.push(`Location: ${loc}`);
  lines.push('');
  if (resume.workHistory?.length) {
    lines.push('=== WORK HISTORY ===');
    for (const j of resume.workHistory) {
      const period = j.isPresent ? `${j.startDate} – Present` : `${j.startDate} – ${j.endDate}`;
      lines.push(`${j.jobTitle} at ${j.company} (${period})`);
      if (j.description)  lines.push(`  ${j.description}`);
      if (j.achievements) lines.push(`  ${j.achievements}`);
    }
    lines.push('');
  }
  if (resume.projects?.length) {
    lines.push('=== PROJECTS ===');
    for (const pr of resume.projects) {
      const period = pr.isPresent
        ? `${pr.startDate} – Present`
        : `${pr.startDate}${pr.endDate ? ' – ' + pr.endDate : ''}`;
      lines.push(`${pr.name} (${period})`);
      if (pr.description) lines.push(`  ${pr.description}`);
      if (pr.techStack)   lines.push(`  Tech: ${pr.techStack}`);
      if (pr.url)         lines.push(`  ${pr.url}`);
    }
    lines.push('');
  }
  if (resume.education?.length) {
    lines.push('=== EDUCATION ===');
    for (const e of resume.education) {
      const df = [e.degree, e.fieldOfStudy].filter(Boolean).join(' in ');
      lines.push(`${e.school}${df ? ' — ' + df : ''} (${e.graduationDate})`);
    }
    lines.push('');
  }
  const s = resume.skills || {};
  const sp: string[] = [];
  if (s.backend)   sp.push(`Backend: ${s.backend}`);
  if (s.frontend)  sp.push(`Frontend: ${s.frontend}`);
  if (s.databases) sp.push(`Databases: ${s.databases}`);
  if (s.devops)    sp.push(`DevOps: ${s.devops}`);
  if (s.other)     sp.push(`Other: ${s.other}`);
  if (sp.length)   { lines.push('=== SKILLS ===', ...sp, ''); }
  if (resume.profileSummary) { lines.push('=== SUMMARY ===', resume.profileSummary, ''); }
  return lines.join('\n');
}

// ── Text post-processor ───────────────────────────────────────────────────────
function cleanGeneratedText(raw: string): string {
  let text = raw.replace(/^(#{1,6}\s[^\n]*\n+)+/, '');
  text = text.replace(/[—–]/g, ', ');
  return text.trim();
}

// ── DOM helper ────────────────────────────────────────────────────────────────
const $ = (id: string) => document.getElementById(id)!;

// ── postMessage to parent (content script) ───────────────────────────────────
function sendUp(action: string, data?: unknown, reqId?: number): void {
  window.parent.postMessage({ type: MSG_UP, action, data, reqId }, '*');
}

// ── API request via content → background ─────────────────────────────────────
function apiRequest(action: string, data: Record<string, unknown>): Promise<any> {
  return new Promise(resolve => {
    const id = ++reqCounter;
    const handler = (e: MessageEvent) => {
      if (e.data?.type === MSG_DOWN && e.data.action === 'response' && e.data.reqId === id) {
        window.removeEventListener('message', handler);
        resolve(e.data.data);
      }
    };
    window.addEventListener('message', handler);
    sendUp(action, data, id);
    setTimeout(() => { window.removeEventListener('message', handler); resolve(null); }, 60_000);
  });
}

// ── UI helpers ────────────────────────────────────────────────────────────────

function updateContextIndicator(): void {
  const el = $('context-indicator');
  const active = getActiveEntry();
  if (!hasResume) {
    el.textContent = 'No resume saved — open Settings to add one';
    el.className = 'warn';
  } else if (active) {
    const label = active.jobTitle || active.company || 'job description';
    el.textContent = `Using: resume + ${label}`;
    el.className = '';
  } else {
    el.textContent = 'No active job — answers will use resume only';
    el.className = '';
  }
  ($('generate-answer-btn') as HTMLButtonElement).disabled = !hasResume;
  ($('cover-letter-btn')    as HTMLButtonElement).disabled = !hasResume;
}

function renderJDList(): void {
  const listEl     = $('jd-list');
  const actionBtns = $('jd-action-btns');
  const active     = getActiveEntry();

  listEl.innerHTML = '';

  if (jdHistory.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'jd-empty';
    empty.textContent = 'No JDs saved yet. Select text on a job page and click + JD.';
    listEl.appendChild(empty);
    actionBtns.classList.add('hidden');
    updateContextIndicator();
    return;
  }

  actionBtns.classList.toggle('hidden', !active);

  jdHistory.forEach(entry => {
    const isActive = entry.id === activeJdId;
    const item = document.createElement('div');
    item.className = 'jd-item' + (isActive ? ' active' : '');
    item.title = entry.jobDescription;

    const top = document.createElement('div');
    top.className = 'jd-item-top';

    const label = document.createElement('span');
    label.className = 'jd-item-label';
    label.textContent = jdEntryLabel(entry);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'jd-item-remove';
    removeBtn.textContent = '✕';
    removeBtn.title = 'Remove from history';
    removeBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      sendUp('removeJd', { id: entry.id });
    });

    top.appendChild(label);
    top.appendChild(removeBtn);

    const preview = document.createElement('div');
    preview.className = 'jd-item-preview';
    const previewText = entry.jobDescription.slice(0, 90).replace(/\s+/g, ' ');
    preview.textContent = entry.jobDescription.length > 90 ? previewText + '…' : previewText;

    item.appendChild(top);
    item.appendChild(preview);

    if (!isActive) {
      item.addEventListener('click', () => sendUp('selectJd', { id: entry.id }));
    } else {
      // active item: clicking again deselects
      item.addEventListener('click', () => sendUp('deselectJd'));
    }

    listEl.appendChild(item);
  });

  // Update header subtitle when a job is active
  updateHeaderSubtitle();
  updateContextIndicator();
}

function updateHeaderSubtitle(): void {
  const active = getActiveEntry();
  const subtitle = $('header-subtitle');
  if (active && (active.jobTitle || active.company)) {
    subtitle.textContent = [active.company, active.jobTitle].filter(Boolean).join(' · ');
    subtitle.classList.remove('hidden');
  } else {
    subtitle.classList.add('hidden');
  }
}

// ── Answer versions (original + rolling revisions) ─────────────────────────────
// Original is pinned and never evicts; up to 2 revisions roll FIFO among
// themselves. Each revision is applied to the most recent revision (or the
// original if none yet), so instructions compound rather than each re-applying
// to the original independently — see runRevise().

interface GenContext {
  question:       string; // fieldLabel for 'answer', task text for 'coverLetter'
  jobDescription: string;
  companyName:    string;
  resumeContent:  string;
  kind?:          'answer' | 'coverLetter'; // coverLetter cards get a Download PDF button
  placement?:     string;                   // where auto-fill put it, e.g. "Attached to the page as .pdf"
}
interface AnswerVersion { label: string; text: string; }

// Download the full letter (header + salutation + body + sign-off) as a PDF,
// same layout as the file auto-fill attaches. Built in memory, saved through the
// browser's normal download flow.
function downloadCoverLetterPdf(body: string, companyName: string): void {
  const header = buildLetterHeader(resumeData);
  const pdf = buildLetterPdf(buildFullLetterText(body, header, companyName), { boldFirstLine: !!header.name });
  const url = URL.createObjectURL(new Blob([pdf as BlobPart], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = coverLetterFilename(header, companyName, 'pdf');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

let lastGenContext: GenContext | null = null;
let originalVersion: AnswerVersion | null = null;
let revisionVersions: AnswerVersion[] = []; // oldest first, max 2
let revisionCounter = 0;

function currentVersionText(): string {
  return revisionVersions.length
    ? revisionVersions[revisionVersions.length - 1].text
    : (originalVersion?.text || '');
}

function buildVersionCard(label: string, text: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'version-card';

  const head = document.createElement('div');
  head.className = 'version-card-head';

  const labelEl = document.createElement('span');
  labelEl.className = 'version-label';
  labelEl.textContent = label;

  const copyBtn = document.createElement('button');
  copyBtn.className = 'sm-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => {
    copyToClipboard(text);
    flashBtn(copyBtn, 'Copied');
  });

  head.appendChild(labelEl);
  const btns = document.createElement('span');
  btns.className = 'version-card-btns';
  if (lastGenContext?.kind === 'coverLetter') {
    const dlBtn = document.createElement('button');
    dlBtn.className = 'sm-btn';
    dlBtn.textContent = 'Download PDF';
    dlBtn.addEventListener('click', () => {
      downloadCoverLetterPdf(text, lastGenContext?.companyName || '');
      flashBtn(dlBtn, 'Saved');
    });
    btns.appendChild(dlBtn);
  }
  btns.appendChild(copyBtn);
  head.appendChild(btns);

  const textEl = document.createElement('div');
  textEl.className = 'version-text';
  textEl.textContent = text;

  card.appendChild(head);
  card.appendChild(textEl);
  return card;
}

function renderVersions(): void {
  const list = $('versions-list');
  list.innerHTML = '';

  if (lastGenContext?.placement) {
    const note = document.createElement('div');
    note.className = 'result-placement';
    note.textContent = `Cover letter · ${lastGenContext.placement}` +
      (lastGenContext.companyName ? ` · ${lastGenContext.companyName}` : '');
    list.appendChild(note);
  }

  if (originalVersion) list.appendChild(buildVersionCard('Original', originalVersion.text));
  revisionVersions.forEach(v => list.appendChild(buildVersionCard(v.label, v.text)));

  $('revise-row').classList.toggle('hidden', !originalVersion);
}

function setReviseStatus(msg: string, kind: 'error' | 'loading' | ''): void {
  const el = $('revise-status');
  el.textContent = msg;
  el.className = 'revise-status' + (kind === 'error' ? ' error' : kind === 'loading' ? ' loading-text' : '');
  el.classList.toggle('hidden', !msg);
}

function showResult(text: string, ctx: GenContext, opts: { copy?: boolean } = {}): void {
  const clean = cleanGeneratedText(text);
  const sec = $('result-section');

  lastGenContext = ctx;
  originalVersion = { label: 'Original', text: clean };
  revisionVersions = [];
  revisionCounter = 0;
  ($('revise-input') as HTMLTextAreaElement).value = '';
  setReviseStatus('', '');

  sec.classList.remove('hidden');
  renderVersions();
  sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  // Auto-fill results don't hijack the clipboard; only user-initiated generations copy.
  if (opts.copy !== false) copyToClipboard(clean);
}

async function runRevise(): Promise<void> {
  if (!lastGenContext) return;
  const input = $('revise-input') as HTMLTextAreaElement;
  const instruction = input.value.trim();
  if (!instruction) return;

  const currentText = currentVersionText();
  if (!currentText) return;

  const myReqId = ++reqCounter;
  pendingReqId = myReqId;

  const reviseBtn = $('revise-btn') as HTMLButtonElement;
  reviseBtn.disabled = true;
  input.disabled = true;
  setReviseStatus('Revising…', 'loading');

  const response = await apiRequest('reviseAnswer', {
    question:       lastGenContext.question,
    currentAnswer:  currentText,
    instruction,
    resumeContent:  lastGenContext.resumeContent,
    jobDescription: lastGenContext.jobDescription,
    companyName:    lastGenContext.companyName,
  });

  reviseBtn.disabled = false;
  input.disabled = false;

  if (pendingReqId !== myReqId) return; // superseded by a newer generate/revise
  pendingReqId = null;

  if (!response) {
    setReviseStatus('No response — check your API key', 'error');
    return;
  }

  const rawText: string = response.answer || '';
  if (!rawText) {
    setReviseStatus(response.error ? errorHtml(response.error) : 'Empty response', 'error');
    return;
  }

  const clean = cleanGeneratedText(rawText);
  revisionCounter += 1;
  revisionVersions.push({ label: `Revision ${revisionCounter}`, text: clean });
  if (revisionVersions.length > 2) revisionVersions.shift();

  input.value = '';
  setReviseStatus('', '');
  renderVersions();
  copyToClipboard(clean);
}

function showExplainResult(text: string): void {
  const clean = cleanGeneratedText(text);
  const sec  = $('explain-section');
  const area = $('explain-area');
  area.textContent = clean;
  sec.classList.remove('hidden');
  sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function copyToClipboard(text: string): Promise<void> {
  return navigator.clipboard.writeText(text).catch(() => {});
}

function flashBtn(btn: HTMLButtonElement, msg: string, ms = 1400): void {
  const orig = btn.textContent || '';
  btn.textContent = msg;
  setTimeout(() => { btn.textContent = orig; }, ms);
}

function errorHtml(status: number | string): string {
  if (status === 401 || String(status).includes('401')) return 'Invalid API key — open Settings';
  if (status === 429 || String(status).includes('429')) return 'Rate limited — try again in a moment';
  if (String(status).includes('network'))               return 'Network error — check your connection';
  if (String(status).includes('no_key'))                return 'No API key — open Settings';
  return `Error: ${status}`;
}

// ── Match card ────────────────────────────────────────────────────────────────

let matchAnalysisText = '';

function showMatchCard(pct: number, label: string, reason: string, analysisText: string): void {
  matchAnalysisText = analysisText;

  // Progress ring: circumference for r=16 is ~100.5
  const circumference = 100.53; // 2 * pi * 16
  const offset = circumference - (pct / 100) * circumference;
  const ringFill = $('match-ring-fill');
  ringFill.setAttribute('stroke-dashoffset', String(offset));

  $('match-pct-label').textContent = `${pct}%`;

  const labelEl = $('match-label');
  labelEl.textContent = label || `${pct}% match`;
  labelEl.classList.remove('match-placeholder');

  const reasonEl = $('match-reason');
  reasonEl.textContent = reason || '';
  reasonEl.classList.toggle('hidden', !reason);

  const detailsBtn = $('match-details-btn');
  if (analysisText) {
    detailsBtn.classList.remove('hidden');
  } else {
    detailsBtn.classList.add('hidden');
  }
}

function initMatchCard(): void {
  let expanded = false;
  $('match-details-btn').addEventListener('click', () => {
    const panel = $('match-analysis-expanded');
    expanded = !expanded;
    if (expanded) {
      panel.textContent = matchAnalysisText;
      panel.classList.remove('hidden');
      ($('match-details-btn') as HTMLButtonElement).textContent = 'Hide';
    } else {
      panel.classList.add('hidden');
      ($('match-details-btn') as HTMLButtonElement).textContent = 'Details';
    }
  });
}

// ── Generate ──────────────────────────────────────────────────────────────────
async function runGenerate(type: 'answer' | 'coverLetter'): Promise<void> {
  if (!hasResume) return;

  const myReqId = ++reqCounter;
  pendingReqId = myReqId;

  const active      = getActiveEntry();
  const question    = ($('question-input') as HTMLTextAreaElement).value.trim();
  const versionsList = $('versions-list');
  const resultSec   = $('result-section');

  resultSec.classList.remove('hidden');
  $('revise-row').classList.add('hidden'); // no answer to revise until this generation lands
  versionsList.innerHTML = '<span class="loading-text">Generating…</span>';

  let response: any;
  if (type === 'answer') {
    response = await apiRequest('generateAnswer', {
      fieldLabel:     question || 'General answer',
      fieldHint:      '',
      resumeContent:  resumeText,
      jobDescription: active?.jobDescription || '',
      companyName:    active?.company || '',
    });
  } else {
    response = await apiRequest('generateCoverLetter', {
      resumeContent:  resumeText,
      jobDescription: active?.jobDescription || '',
      companyName:    active?.company || '',
      jobTitle:       active?.jobTitle || '',
      question:       question || '',
    });
  }

  if (pendingReqId !== myReqId) return; // superseded
  pendingReqId = null;

  if (!response) {
    versionsList.textContent = 'No response — check your API key';
    return;
  }

  const rawText: string = type === 'answer'
    ? (response.answer || '')
    : (response.coverLetter || '');

  if (!rawText) {
    versionsList.textContent = response.error ? errorHtml(response.error) : 'Empty response';
    return;
  }

  showResult(rawText, {
    question:       type === 'answer' ? (question || 'General answer') : (question || 'Cover letter for this application'),
    jobDescription: active?.jobDescription || '',
    companyName:    active?.company || '',
    resumeContent:  resumeText,
    kind:           type,
  });
}

// ── Tab switching ─────────────────────────────────────────────────────────────

function switchTab(tab: 'workspace' | 'fields'): void {
  (['workspace', 'fields'] as const).forEach(t => {
    document.getElementById(`tab-btn-${t}`)!.classList.toggle('active', t === tab);
    const panel = document.getElementById(`panel-${t}`)!;
    panel.style.display = t === tab ? 'flex' : 'none';
  });
  if (tab === 'fields') document.getElementById('tab-btn-fields')!.classList.remove('has-attention');
}

// ── Fill progress (new grouped layout) ───────────────────────────────────────

interface FillFieldEntry {
  id?: number;
  label: string;
  filled: boolean;
  value?: string;
  reason?: string;
  type?: string; // 'pdf' | 'field'
  status?: 'unconfirmed';
}

const allFillEntries: FillFieldEntry[] = [];
const thinkingEntries = new Map<string, HTMLElement>();
let lastFillCounts = { filled: 0, total: 0 };
let fillComplete = false;

// ── Multi-page applications ───────────────────────────────────────────────────
// A wizard's steps each get their own record, so advancing a page no longer
// leaves the panel showing the previous page's results as if they were current.
// content.ts identifies steps (see formSteps.ts) and tags every fill event with
// the step it belongs to.

interface StepInfo {
  key: string;
  label: string;
  index: number | null;
  total: number | null;
  fieldCount: number;
  needsResumeUpload: boolean;
}

interface StepRecord extends StepInfo {
  filled: number;
  totalFields: number;
  done: boolean;
  /** What this step's field list looked like, so going back can restore it. */
  entries: FillFieldEntry[];
}

const stepHistory = new Map<string, StepRecord>();
let currentStep: StepInfo | null = null;   // the step a fill is running/ran against
let pendingStep: StepInfo | null = null;   // detected, not filled yet

// A fill trigger is fire-and-forget across frames, so the only proof it landed
// is a 'fillStart' coming back. Without this, a trigger that never reached the
// page looks exactly like one that ran and found nothing.
const TRIGGER_ACK_MS = 2500;
let ackTimer: ReturnType<typeof setTimeout> | null = null;

function stepInfoFrom(data: any): StepInfo | null {
  if (!data?.stepKey) return null;
  return {
    key:               data.stepKey,
    label:             data.stepLabel || 'This page',
    index:             data.stepIndex ?? null,
    total:             data.stepTotal ?? null,
    fieldCount:        data.fieldCount ?? 0,
    needsResumeUpload: !!data.needsResumeUpload,
  };
}

function stepPosition(s: StepInfo): string {
  if (s.index && s.total) return `Step ${s.index} of ${s.total}`;
  if (s.index) return `Step ${s.index}`;
  return '';
}

function showFillError(message: string): void {
  const el = $('fill-error');
  el.textContent = message;
  el.style.display = '';
}

function clearFillError(): void {
  $('fill-error').style.display = 'none';
}

function armTriggerAck(): void {
  if (ackTimer) clearTimeout(ackTimer);
  ackTimer = setTimeout(() => {
    ackTimer = null;
    showFillError('The page didn\'t respond. Reload the tab and try again.');
    ($('refill-btn') as HTMLButtonElement).disabled = false;
    ($('fill-page-btn') as HTMLButtonElement).disabled = false;
  }, TRIGGER_ACK_MS);
}

function clearTriggerAck(): void {
  if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
}

/** The application moved to a page we haven't filled. Offer to fill it. */
function handleStepChange(data: any): void {
  const step = stepInfoFrom(data);
  if (!step) return;

  // A step we've already filled and come back to. Don't offer to redo the work —
  // put that step's own results back on screen instead. Without restoring them
  // the panel is left blank: the banner for the step we just left cleared the
  // feed and hid the Refill/Reupload row, and nothing brought them back.
  const known = stepHistory.get(step.key);
  if (data.alreadyFilled || known?.done) {
    pendingStep = null;
    renderNewPageBanner();
    if (known) {
      currentStep = step;
      allFillEntries.length = 0;
      allFillEntries.push(...known.entries);
      lastFillCounts = { filled: known.filled, total: known.totalFields };
      fillComplete = true;
      setFillEmptyState(false);
      $('fill-feed-header').textContent = `${known.label} — filled earlier`;
      $('fill-feed-header-row').style.display = '';
      ($('refill-btn') as HTMLButtonElement).disabled = false;
      ($('reupload-btn') as HTMLButtonElement).disabled = false;
      renderFillComplete(known.filled, known.totalFields);
      renderStepsStrip();
    }
    return;
  }

  pendingStep = step;
  clearFillError();
  setFillEmptyState(false);
  renderNewPageBanner();
  renderStepsStrip();

  // The banner lives in the Fill progress panel, so it is invisible while the
  // Workspace tab is up — which is the tab the sidebar opens on. Switch to it,
  // unless the user is mid-sentence in the workspace: having the panel yanked
  // out from under a half-written answer is worse than a missed prompt, and the
  // tab keeps a marker so it is still findable.
  const typingInWorkspace = document.activeElement
    && $('panel-workspace').contains(document.activeElement)
    && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (typingInWorkspace) $('tab-btn-fields').classList.add('has-attention');
  else switchTab('fields');
}

function renderNewPageBanner(): void {
  const box = $('fill-newpage');
  if (!pendingStep) { box.style.display = 'none'; return; }

  $('newpage-title').textContent = pendingStep.label;
  const bits = [stepPosition(pendingStep), `${pendingStep.fieldCount} field${pendingStep.fieldCount === 1 ? '' : 's'}`]
    .filter(Boolean);
  if (pendingStep.needsResumeUpload) bits.push('resume upload');
  $('newpage-sub').textContent = bits.join(' · ');
  ($('fill-page-btn') as HTMLButtonElement).disabled = false;
  box.style.display = '';

  // The previous step's field list is no longer what the user is looking at.
  $('fill-feed').innerHTML = '';
  $('fill-progress-bar').classList.add('hidden');
  $('fill-feed-header-row').style.display = 'none';
}

function renderStepsStrip(): void {
  const strip = $('fill-steps-strip');
  // The step whose results the feed below is already showing doesn't need a
  // second, summarised row. While a new-page banner is up the feed is empty, so
  // every finished step belongs in the strip.
  const showingInFeed = pendingStep ? null : currentStep?.key;
  const done = Array.from(stepHistory.values()).filter(s => s.done && s.key !== showingInFeed);
  if (done.length === 0) { strip.style.display = 'none'; return; }

  strip.innerHTML = '';
  const label = document.createElement('div');
  label.className = 'fill-group-label';
  label.textContent = done.length === 1 ? 'Earlier page' : 'Earlier pages';
  strip.appendChild(label);

  for (const s of done) {
    const row = document.createElement('div');
    row.className = 'step-history-row';
    const name = document.createElement('span');
    name.className = 'step-history-name';
    name.textContent = s.label;
    const count = document.createElement('span');
    count.className = 'step-history-count';
    count.textContent = `${s.filled}/${s.totalFields}`;
    row.appendChild(name);
    row.appendChild(count);
    strip.appendChild(row);
  }
  strip.style.display = '';
}

function esc(s: string): string {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function inferGroup(label: string): 'personal' | 'documents' | 'other' {
  const l = label.toLowerCase();
  if (/name|email|phone|city|state|country|address|location/.test(l)) return 'personal';
  if (/pdf|resume|cv|upload|file/.test(l)) return 'documents';
  return 'other';
}

function checkmarkSvg(): string {
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--success)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;
}

function renderFillComplete(filledCount: number, totalCount: number): void {
  const feed = $('fill-feed');
  feed.innerHTML = '';

  // Progress bar
  const progressBar = $('fill-progress-bar');
  progressBar.classList.remove('hidden');
  ($('fill-count-num') as HTMLElement).textContent = String(filledCount);
  ($('fill-count-denom') as HTMLElement).textContent = `/${totalCount}`;
  const pct = totalCount > 0 ? Math.round((filledCount / totalCount) * 100) : 0;
  ($('fill-track-fill') as HTMLElement).style.width = `${pct}%`;

  // Partition entries
  const attention    = allFillEntries.filter(e => !e.filled && e.type !== 'pdf');
  const unconfirmed   = allFillEntries.filter(e => e.filled && e.status === 'unconfirmed' && e.type !== 'pdf');
  const filledFields = allFillEntries.filter(e => e.filled && e.status !== 'unconfirmed' && e.type !== 'pdf');
  const pdfEntries  = allFillEntries.filter(e => e.type === 'pdf');

  // Needs attention
  if (attention.length > 0) {
    const groupLabel = document.createElement('div');
    groupLabel.className = 'fill-group-label danger';
    groupLabel.textContent = 'Needs attention';
    feed.appendChild(groupLabel);

    attention.forEach(entry => {
      const item = document.createElement('div');
      item.className = 'fill-attention-item';
      const row = document.createElement('div');
      row.className = 'fill-attention-row';
      const name = document.createElement('span');
      name.className = 'fill-attention-name';
      name.textContent = entry.label;
      row.appendChild(name);

      // A field we could NOT fill is the one you most want to retry, so it gets
      // a real Refill button whenever content.ts registered a target for it —
      // the same control the filled chips have. Without a target (no element to
      // retry against, e.g. a multi-input date) it falls back to the old static
      // "Fill manually" hint.
      if (entry.id !== undefined) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'fill-attention-refill';
        retryBtn.textContent = '↻ Retry';
        retryBtn.title = 'Try filling this field again';
        retryBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          retryBtn.disabled = true;
          retryBtn.classList.add('spinning');
          sendUp('refillField', { id: entry.id });
        });
        row.appendChild(retryBtn);
      } else {
        const action = document.createElement('span');
        action.className = 'fill-attention-action';
        action.textContent = 'Fill manually';
        row.appendChild(action);
      }
      item.appendChild(row);
      if (entry.reason) {
        const reason = document.createElement('div');
        reason.className = 'fill-attention-reason';
        reason.textContent = entry.reason;
        item.appendChild(reason);
      }
      feed.appendChild(item);
    });
  }

  // Unconfirmed — value was written but a read-back check didn't confirm it stuck
  if (unconfirmed.length > 0) {
    const groupLabel = document.createElement('div');
    groupLabel.className = 'fill-group-label warning';
    groupLabel.textContent = 'May not have saved';
    feed.appendChild(groupLabel);

    unconfirmed.forEach(entry => {
      const item = document.createElement('div');
      item.className = 'fill-attention-item warning';
      const row = document.createElement('div');
      row.className = 'fill-attention-row';
      const name = document.createElement('span');
      name.className = 'fill-attention-name';
      name.textContent = entry.label;
      const action = document.createElement('span');
      action.className = 'fill-attention-action warning';
      action.textContent = 'Check on page';
      row.appendChild(name);
      row.appendChild(action);
      item.appendChild(row);
      const reason = document.createElement('div');
      reason.className = 'fill-attention-reason';
      reason.textContent = entry.reason || 'Click into the field on the page to fix';
      item.appendChild(reason);
      feed.appendChild(item);
    });
  }

  // Filled — group by type
  const groups: Record<string, FillFieldEntry[]> = {
    personal:  filledFields.filter(e => inferGroup(e.label) === 'personal'),
    documents: [...pdfEntries, ...filledFields.filter(e => inferGroup(e.label) === 'documents')],
    other:     filledFields.filter(e => inferGroup(e.label) === 'other'),
  };

  const groupNames: Record<string, string> = {
    personal:  'Personal info',
    documents: 'Documents',
    other:     'Other fields',
  };

  for (const key of ['personal', 'documents', 'other'] as const) {
    const group = groups[key];
    if (!group.length) continue;

    const groupLabel = document.createElement('div');
    groupLabel.className = 'fill-group-label success';
    groupLabel.textContent = groupNames[key];
    feed.appendChild(groupLabel);

    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'fill-chips-wrap';

    group.forEach(entry => {
      const chip = document.createElement('div');
      chip.className = 'fill-chip';
      const labelText = entry.type === 'pdf'
        ? 'Stored resume PDF attached (file-upload copy)'
        : entry.label;
      chip.innerHTML = checkmarkSvg() + `<span>${esc(labelText)}</span>`;

      // PDF entries have no field to refill and aren't disambiguated the same way,
      // so they keep the plain chip. Every other filled field got a refillId when
      // it was originally filled (content.ts) — a few field types don't have one
      // yet (custom-select/React-Select dropdowns, Workday cascading country/state).
      if (entry.type !== 'pdf') {
        // Hover reveals the full label + current value — chips are compact and
        // grouped, so this is how similar-looking fields get told apart.
        chip.title = entry.value ? `${entry.label}\n${entry.value}` : entry.label;

        if (entry.id !== undefined) {
          const refillBtn = document.createElement('button');
          refillBtn.type = 'button';
          refillBtn.className = 'fill-chip-refill';
          refillBtn.textContent = '↻';
          refillBtn.title = 'Refill this field';
          refillBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            refillBtn.disabled = true;
            refillBtn.classList.add('spinning');
            sendUp('refillField', { id: entry.id });
          });
          chip.appendChild(refillBtn);
        }
      }

      chipsWrap.appendChild(chip);
    });

    feed.appendChild(chipsWrap);
  }
}

function appendFeedEntry(opts: { label: string; icon: string; cls: string; value?: string; id?: number }): HTMLElement {
  const feed = $('fill-feed');
  const el   = document.createElement('div');
  el.className = `feed-entry ${opts.cls}`;
  el.dataset.label = opts.label;
  if (opts.id !== undefined) el.dataset.id = String(opts.id);
  el.innerHTML =
    `<span class="feed-icon">${opts.icon}</span>` +
    `<span class="feed-label" title="${esc(opts.label)}">${esc(opts.label)}</span>` +
    (opts.value ? `<span class="feed-value" title="${esc(opts.value)}">${esc(opts.value)}</span>` : '');
  feed.appendChild(el);
  feed.scrollTop = feed.scrollHeight;
  return el;
}

function handleFillStart(data?: any): void {
  clearTriggerAck();
  clearFillError();
  switchTab('fields');
  fillHasStarted = true;
  fillComplete = false;
  setFillEmptyState(false);
  thinkingEntries.clear();
  allFillEntries.length = 0;
  $('fill-feed').innerHTML = '';
  $('fill-progress-bar').classList.add('hidden');

  // A fill answers whichever step raised it, so the banner offering to fill that
  // step has done its job.
  const step = stepInfoFrom(data);
  if (step) currentStep = step;
  pendingStep = null;
  renderNewPageBanner();
  renderStepsStrip();

  $('fill-feed-header').textContent = currentStep
    ? `Filling ${currentStep.label}…`
    : 'Filling form…';
  ($('refill-btn') as HTMLButtonElement).disabled = true;
  ($('reupload-btn') as HTMLButtonElement).disabled = true;
}

function handleFillProgress(data: any): void {
  if (data.type === 'ai_thinking') {
    const el = appendFeedEntry({ label: data.label, icon: '↻', cls: 'fe-thinking', value: 'Generating…' });
    thinkingEntries.set(data.label, el);
    return;
  }
  if (data.type === 'field') {
    allFillEntries.push({ id: data.id, label: data.label, filled: data.filled, value: data.value, reason: data.reason, type: 'field' });

    const existing = thinkingEntries.get(data.label);
    if (existing) {
      thinkingEntries.delete(data.label);
      existing.className = `feed-entry ${data.filled ? 'fe-filled' : 'fe-failed'}`;
      existing.querySelector<HTMLElement>('.feed-icon')!.textContent = data.filled ? '✓' : '✗';
      const valEl = existing.querySelector<HTMLElement>('.feed-value');
      if (valEl && data.value) valEl.textContent = String(data.value).slice(0, 45);
      if (data.id !== undefined) existing.dataset.id = String(data.id);
    } else {
      appendFeedEntry({
        id:    data.id,
        label: data.label,
        icon:  data.filled ? '✓' : '✗',
        cls:   data.filled ? 'fe-filled' : 'fe-failed',
        value: data.value ? String(data.value).slice(0, 45) : undefined,
      });
    }
    return;
  }
  if (data.type === 'pdf') {
    const idx = allFillEntries.findIndex(e => e.type === 'pdf');
    if (idx >= 0) allFillEntries[idx].filled = data.filled;
    else allFillEntries.push({ label: 'Resume PDF', filled: data.filled, type: 'pdf' });

    if (fillComplete) {
      // A 'pdf' message while fillComplete is still true can only come from the
      // standalone Reupload button — a full fill always flips fillComplete to
      // false (via handleFillStart) before it emits its own 'pdf' step.
      ($('reupload-btn') as HTMLButtonElement).disabled = false;
      renderFillComplete(lastFillCounts.filled, lastFillCounts.total);
    } else {
      appendFeedEntry({ label: 'Resume PDF', icon: '📎', cls: 'fe-pdf',
        value: data.filled ? 'Attached' : 'No file field found' });
    }
    return;
  }
  if (data.type === 'field_update') {
    handleFieldUpdate(data);
  }
}

// A field written earlier (AI text answer) got a status change — either the initial
// read-back check found it didn't stick, or a Regenerate/Write custom fix ran on
// the page via the fieldFixOverlay icon. Patch it wherever it's currently rendered.
function handleFieldUpdate(data: { id?: number; status?: 'unconfirmed'; value?: string; reason?: string }): void {
  if (data.id === undefined) return;
  const entry = allFillEntries.find(e => e.id === data.id);
  if (!entry) return;
  entry.status = data.status;
  if (data.value !== undefined) entry.value = data.value;
  if (data.reason !== undefined) entry.reason = data.reason;

  // A successful refill has to move the entry out of "Needs attention".
  // renderFillComplete partitions on `filled`, and this only ever set `status`,
  // so a field that retried successfully stayed in the danger group (reading
  // "Refilled") and the progress count never moved. Only visible since unfilled
  // entries started rendering at all, which is what gave them a Retry button.
  if (data.status !== 'unconfirmed' && data.value) {
    if (!entry.filled) {
      entry.filled = true;
      lastFillCounts.filled += 1;
    }
  }

  if (fillComplete) {
    renderFillComplete(lastFillCounts.filled, lastFillCounts.total);
    return;
  }

  const feedEntry = document.querySelector<HTMLElement>(`.feed-entry[data-id="${data.id}"]`);
  if (!feedEntry) return;
  if (data.status === 'unconfirmed') {
    feedEntry.className = 'feed-entry fe-unconfirmed';
    feedEntry.querySelector<HTMLElement>('.feed-icon')!.textContent = '⚠';
  } else {
    feedEntry.className = 'feed-entry fe-filled';
    feedEntry.querySelector<HTMLElement>('.feed-icon')!.textContent = '✓';
  }
  const valEl = feedEntry.querySelector<HTMLElement>('.feed-value');
  if (valEl && data.value) valEl.textContent = String(data.value).slice(0, 45);
}

function handleFillComplete(data: any): void {
  clearTriggerAck();
  const step = stepInfoFrom(data) ?? currentStep;
  $('fill-feed-header').textContent = step ? `${step.label} — filled` : 'Fill complete';
  ($('refill-btn') as HTMLButtonElement).disabled = false;
  ($('reupload-btn') as HTMLButtonElement).disabled = false;
  const filledCount = data.filledCount ?? 0;
  const totalCount  = data.totalCount  ?? allFillEntries.length;
  lastFillCounts = { filled: filledCount, total: totalCount };
  fillComplete = true;

  // runFill reports its own failures here rather than dying quietly — see the
  // catch block in content.ts.
  if (data.error) showFillError(data.error);
  else if (totalCount === 0) showFillError('Nothing on this page matched anything in your resume.');

  if (step) {
    currentStep = step;
    stepHistory.set(step.key, {
      ...step, filled: filledCount, totalFields: totalCount, done: true,
      entries: allFillEntries.slice(),
    });
    renderStepsStrip();
  }

  renderFillComplete(filledCount, totalCount);
}

// ── Fill empty state ──────────────────────────────────────────────────────────
let fillHasStarted = false;

function setFillEmptyState(empty: boolean): void {
  const emptyEl = $('fill-empty-state');
  const progressEl = $('fill-progress-bar');
  const feedEl = $('fill-feed');
  const headerRowEl = $('fill-feed-header-row');
  emptyEl.style.display    = empty ? '' : 'none';
  progressEl.style.display = empty ? 'none' : '';
  feedEl.style.display     = empty ? 'none' : '';
  headerRowEl.style.display = empty ? 'none' : '';
  if (empty) {
    $('fill-newpage').style.display = 'none';
    $('fill-steps-strip').style.display = 'none';
    $('fill-error').style.display = 'none';
  }
}

const SUN_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const MOON_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

function applyThemeToggleIcon(theme: string) {
  const btn = document.getElementById('theme-toggle-btn');
  if (btn) btn.innerHTML = theme === 'dark' ? SUN_ICON : MOON_ICON;
}

// ── Init ──────────────────────────────────────────────────────────────────────
async function init(): Promise<void> {
  // Apply theme from storage
  chrome.storage.local.get(['jae_theme'], (res: any) => {
    const theme = res.jae_theme || 'light';
    document.documentElement.setAttribute('data-theme', theme);
    applyThemeToggleIcon(theme);
  });

  $('theme-toggle-btn').addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    applyThemeToggleIcon(next);
    chrome.storage.local.set({ jae_theme: next });
  });

  const stored = await new Promise<any>(resolve => {
    chrome.storage.local.get(['resume'], r => resolve(r.resume || null));
  });
  if (stored?.personal) {
    hasResume  = true;
    resumeData = stored;
    resumeText = formatResume(stored);
  }

  setFillEmptyState(true); // show empty state until a fill starts
  renderJDList();
  initMatchCard();

  $('close-btn').addEventListener('click', () => sendUp('hideSidebar'));
  $('settings-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

  // Fill this application button in empty state — first fill, attaches the resume PDF
  $('fill-empty-trigger-btn').addEventListener('click', () => {
    armTriggerAck();
    sendUp('triggerFill', { attachPdf: true });
  });

  // "Fill this page" on the new-page banner. The resume PDF is re-attached only
  // when this particular step is asking for one — Workday wants it on My
  // Experience, not on step 1 — so a step that doesn't can't have its fields
  // disturbed by the site's own resume-parsing autofill firing again.
  $('fill-page-btn').addEventListener('click', () => {
    ($('fill-page-btn') as HTMLButtonElement).disabled = true;
    armTriggerAck();
    sendUp('triggerFill', { attachPdf: !!pendingStep?.needsResumeUpload });
  });

  // Refill button — re-runs the field fill after one has already completed.
  // Does NOT re-attach the resume PDF (use the Reupload button for that) —
  // re-attaching on every refill could re-trigger the page's own resume-upload
  // autofill and wipe fields that were just fixed.
  $('refill-btn').addEventListener('click', () => {
    ($('refill-btn') as HTMLButtonElement).disabled = true;
    armTriggerAck();
    sendUp('triggerFill', { attachPdf: false });
  });

  // Reupload button — re-attaches the stored resume PDF only, without refilling
  // other fields. Separate from Refill so re-attaching doesn't disturb fields
  // that already look right.
  $('reupload-btn').addEventListener('click', () => {
    ($('reupload-btn') as HTMLButtonElement).disabled = true;
    sendUp('triggerReupload');
  });

  $('copy-jd-btn').addEventListener('click', () => {
    const active = getActiveEntry();
    if (!active) return;
    copyToClipboard(active.jobDescription);
    flashBtn($('copy-jd-btn') as HTMLButtonElement, 'Copied');
  });

  $('deselect-jd-btn').addEventListener('click', () => {
    sendUp('deselectJd');
  });

  $('generate-answer-btn').addEventListener('click', () => runGenerate('answer'));
  $('cover-letter-btn').addEventListener('click',    () => runGenerate('coverLetter'));

  $('revise-btn').addEventListener('click', () => runRevise());
  $('revise-input').addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runRevise(); }
  });

  $('copy-explain-btn').addEventListener('click', () => {
    copyToClipboard($('explain-area').textContent || '');
    flashBtn($('copy-explain-btn') as HTMLButtonElement, 'Copied');
  });

  // Tab switching
  $('tab-btn-workspace').addEventListener('click', () => switchTab('workspace'));
  $('tab-btn-fields').addEventListener('click',   () => switchTab('fields'));

  sendUp('sidebarReady');
}

// ── Messages from host ────────────────────────────────────────────────────────
window.addEventListener('message', (e: MessageEvent) => {
  if (e.data?.type !== MSG_DOWN) return;
  const { action, data } = e.data as { action: string; data: any };

  if (action === 'init') {
    jdHistory      = data?.history    ?? [];
    activeJdId     = data?.activeJdId ?? null;
    currentPageUrl = data?.url        ?? '';
    renderJDList();
    return;
  }

  if (action === 'historyUpdated') {
    jdHistory  = data?.history    ?? [];
    activeJdId = data?.activeJdId ?? null;
    renderJDList();
    return;
  }

  if (action === 'setQuestion') {
    ($('question-input') as HTMLTextAreaElement).value = (data as any).text || '';
    $('question-input').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    ($('question-input') as HTMLTextAreaElement).focus();
    return;
  }

  if (action === 'fillStart')    { handleFillStart(data);     return; }
  if (action === 'fillProgress') { handleFillProgress(data);  return; }
  if (action === 'fillComplete') { handleFillComplete(data);  return; }
  if (action === 'stepChange')   { handleStepChange(data);    return; }

  if (action === 'response') {
    // Match analysis results come through the response handler in apiRequest.
    // But if the result contains a match percentage, update the match card.
    if (data && typeof data.percentage === 'number') {
      const label = data.percentage >= 80 ? 'Exceptional match'
                  : data.percentage >= 60 ? 'Strong match'
                  : data.percentage >= 40 ? 'Partial match'
                  : 'Weak match';
      const reason = data.analysis ? data.analysis.split('.')[0].trim() : '';
      showMatchCard(data.percentage, label, reason, data.analysis || '');
    }
    return;
  }

  if (action === 'showCoverLetter') {
    // Auto-fill wrote a cover letter (typed in, attached as a file, or couldn't
    // place it). Mirror it into the same Result/versions panel as "Write cover
    // letter", with Download PDF and Revise. Only jump to the Workspace tab when
    // the user has to act (not attached); otherwise leave the fill progress view.
    const d = data as { text: string; jobDescription?: string; companyName?: string; placement?: string; focus?: boolean };
    if (d?.text) {
      showResult(d.text, {
        question:       'Cover letter for this application',
        jobDescription: d.jobDescription || '',
        companyName:    d.companyName || '',
        resumeContent:  resumeText,
        kind:           'coverLetter',
        placement:      d.placement,
      }, { copy: false });
      if (d.focus) switchTab('workspace');
    }
    return;
  }

  if (action === 'showExplain') {
    const result = data as { ok: boolean; text?: string; error?: string };
    if (result.ok && result.text) {
      showExplainResult(result.text);
    } else {
      const sec  = $('explain-section');
      const area = $('explain-area');
      area.textContent = errorHtml(result.error || 'unknown');
      sec.classList.remove('hidden');
    }
    return;
  }
});

document.addEventListener('DOMContentLoaded', init);
