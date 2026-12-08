// Content script - runs on job posting pages
import { detectQuestionType, isLikelyOpenQuestion } from '../utils/questionAnswerer';
import { JobData, FieldLogEntry, FormLogEntry } from '../types/resume';
import { logger } from '../utils/logger';
import { isDev, getDevConfig } from '../config/devMode';
import { initSelectionToolbar } from './selectionToolbar';
import { initSidebarHost, postToSidebar, setLocalFillHandlers } from './sidebarHost';
import { initFieldFixOverlay, registerAiField, updateFieldStatus, verifyFieldWrite, triggerRegenerate } from './fieldFixOverlay';
import { isWorkdayPage, activateNestedWorkdaySelect, fillWorkdayApplication, rewriteWorkdayField, isWorkdayPromptInput, isWorkdayOwnedField, workdayStepLabel, isInsideWorkdayButtonSelect } from './workday';
import {
  registerStepLabelProvider, startStepWatcher, describeCurrentStep,
  pauseStepWatch, resumeStepWatch, StepDescriptor,
} from './formSteps';
import { captureAnswer } from './collectedInput';
import { buildLetterHeader, buildFullLetterText, buildLetterPdf, coverLetterFilename, fileTypeAccepted } from '../utils/coverLetterFile';

interface FillResult {
  fields: FieldLogEntry[];
  jobTitle: string;
  company: string;
  boardType: string;
}

// ── Per-field Refill registry ─────────────────────────────────────────────────
// Lets the sidebar re-run just ONE field's fill logic on demand (e.g. after the
// site's own autofill silently clobbers a field JAE already filled — see
// refillField below). Not gated on any clobber detection — purely user-triggered.
type RefillTarget =
  | { kind: 'ai-text'; aiFieldId: number }
  | { kind: 'pattern-text'; el: HTMLInputElement | HTMLTextAreaElement }
  | { kind: 'select'; el: HTMLSelectElement }
  | { kind: 'radio-group'; name: string }
  | { kind: 'button-group'; container: HTMLElement }
  // Workday's Country/State/Degree render as <button aria-haspopup="listbox">
  // rather than <select>, and its text fields need the same commit-and-verify
  // write the Workday pass uses, so they get their own refill kinds.
  | { kind: 'workday-select'; el: HTMLElement; value: string }
  | { kind: 'workday-text'; el: HTMLElement; value: string }
  // A Workday prompt/typeahead (How Did You Hear About Us?) is NOT a button
  // select: it has no aria-expanded or aria-controls, so pickWorkdayButtonSelect
  // can never succeed on it. Refill has to replay the same two-level path the
  // original fill used, which needs the category keywords too.
  | { kind: 'workday-prompt'; el: HTMLInputElement; container: Element; keywords: string[]; categoryKeywords?: string[] };

const refillRegistry = new Map<number, RefillTarget>();
// Non-AI refill targets count DOWN from -1 so their ids can never collide with
// fieldFixOverlay's own (always-positive, starting at 1) AI-field ids — those are
// reused directly as refill ids for 'ai-text' targets (see fillOpenEndedWithAI),
// which keeps the sidebar's one "id" per chip consistent with the id
// fieldFixOverlay already emits on field_update (regenerate via the on-page icon)
// without changing that existing flow at all.
let nextNonAiRefillId = -1;

function registerNonAiRefillTarget(target: Exclude<RefillTarget, { kind: 'ai-text' }>): number {
  const id = nextNonAiRefillId--;
  refillRegistry.set(id, target);
  return id;
}

// ── Fill progress streaming to sidebarHost ────────────────────────────────────
function emitFillProgress(data: Record<string, unknown>): void {
  try {
    (window.top || window).postMessage({ __jae_fill: true, ...data }, '*');
  } catch {
    window.postMessage({ __jae_fill: true, ...data }, '*');
  }
}

function first(...candidates: (string | null | undefined)[]): string {
  for (const c of candidates) {
    const t = c?.trim();
    if (t) return t;
  }
  return '';
}

function getText(selector: string): string {
  return document.querySelector(selector)?.textContent?.trim() || '';
}

// ─── New content-based detection ────────────────────────────────────────────

interface JobDetectionResult {
  isJobPosting: boolean;
  confidence: number; // 0-100
  signals: {
    jobDetails: number;
    applicationForm: number;
    either: number;
  };
  jobData?: JobData;
}

function scoreJobDescriptionContent(): number {
  let score = 0;
  const bodyText = document.body.textContent?.toLowerCase() || '';
  const fullText = document.body.textContent || '';

  // URL-based boost: known job board patterns are strong signals
  const url = window.location.href;
  if (url.includes('ashby_jid') || url.includes('jobs.ashbyhq.com') ||
      url.includes('jobs.lever.co') || url.includes('greenhouse.io') ||
      url.includes('linkedin.com/jobs') || url.includes('indeed.com/viewjob') ||
      url.includes('workday.com') || url.includes('pinpointhq.com')) {
    score += 10;
  }

  // Signal 1: Job title heading + location (10 pts)
  const headings = document.querySelectorAll('h1, h2');
  const hasJobTitle = Array.from(headings).some(
    h => (h.textContent?.length ?? 0) > 5 && (h.textContent?.length ?? 0) < 150
  );
  if (hasJobTitle) score += 5;

  if (bodyText.includes('location') || bodyText.includes('based in') || /remote|on-site|hybrid/i.test(bodyText)) {
    score += 5;
  }

  // Signal 2: Job description keywords — also match curly apostrophe variant (15 pts)
  // Broad list covers standard boards AND branded language (Tesla "What to Expect",
  // Google "Minimum qualifications", etc.)
  const descKeywords = [
    'responsibilities', 'you will', "what you'll do", "what you\u2019ll do",
    'requirements', 'qualifications', 'about the role',
    'about this position', 'job description', 'what you will do',
    'employment type', 'department', 'compensation',
    // Broader section headers used by in-house career sites
    'what to expect', 'your role', 'the role', 'about you',
    'we are looking for', 'minimum qualifications', 'basic qualifications',
    'preferred qualifications', 'what we offer', 'job type', 'full-time',
    'req. id', 'req id',
  ];
  const found = descKeywords.filter(k => bodyText.includes(k)).length;
  if (found >= 3) score += 15;
  else if (found >= 2) score += 10;
  else if (found >= 1) score += 5;

  // Signal 3: Content length (10 pts)
  const wordCount = fullText.split(/\s+/).length;
  if (wordCount > 500) score += 10;
  else if (wordCount > 300) score += 5;

  // Signal 4: Multiple sections (5 pts)
  const sections = document.querySelectorAll('h2, h3, [class*="section"]');
  if (sections.length >= 2) score += 5;

  return Math.min(score, 40);
}

function scoreApplicationForm(): number {
  let score = 0;
  const bodyText = document.body.textContent?.toLowerCase() || '';

  // Primary: querySelector for visible form fields
  const formFields = document.querySelectorAll(
    'input[type="text"], input[type="email"], input[type="tel"], textarea, select, input[type="file"], input[type="checkbox"], input[type="radio"]'
  );

  if (formFields.length > 0) {
    score += 20;
  } else {
    // Fallback: Ashby and other SPAs sometimes render fields in Shadow DOM or
    // async. Detect by visible text labels that only appear on an application form.
    const formTextSignals = ['type here', 'upload file', 'drag and drop', 'upload resume', 'autofill from resume'];
    const hasFormText = formTextSignals.some(s => bodyText.includes(s));
    if (hasFormText) score += 20;
    else return 0; // no form evidence at all
  }

  const appKeywords = ['why interested', 'cover letter', 'resume', 'portfolio', 'additional information', 'why apply'];
  if (appKeywords.some(k => bodyText.includes(k))) score += 10;

  const buttons = document.querySelectorAll('button, a[role="button"]');
  const hasApplyBtn = Array.from(buttons).some(btn => /apply|submit|send/i.test(btn.textContent || ''));
  if (hasApplyBtn) score += 10;

  return Math.min(score, 40);
}

function detectTabs(): { hasTabs: boolean; tabNames: string[] } {
  const tabSelectors = ['[role="tab"]', '[class*="tab"]', 'button[data-tab]', '[class*="panel"]'];
  let tabs: NodeListOf<Element> | Element[] = [];
  for (const sel of tabSelectors) {
    tabs = document.querySelectorAll(sel);
    if (tabs.length > 0) break;
  }
  if (!tabs.length) return { hasTabs: false, tabNames: [] };
  const tabNames = Array.from(tabs).map(t => t.textContent?.trim()).filter(Boolean) as string[];
  logger.debug('Found tabs:', tabNames);
  return { hasTabs: true, tabNames };
}

function detectJobPosting(): JobDetectionResult {
  logger.debug('Starting detection...');

  detectTabs(); // logs tab info for debugging

  const jobDetails = scoreJobDescriptionContent();
  const applicationForm = scoreApplicationForm();
  const either = (jobDetails > 0 || applicationForm > 0) ? 20 : 0;
  const confidence = jobDetails + applicationForm + either;

  logger.debug(`Scores — details:${jobDetails} form:${applicationForm} bonus:${either} total:${confidence}% → ${confidence > 70 ? 'JOB POSTING' : 'NOT A JOB POSTING'}`);

  let jobData: JobData | undefined;
  if (jobDetails > 10) {
    const extracted = extractJobData();
    if (extracted) jobData = extracted;
    logger.debug('Job data extracted:', jobData);
  }

  return {
    isJobPosting: confidence > 70,
    confidence,
    signals: { jobDetails, applicationForm, either },
    jobData,
  };
}

// Extract job data using platform-specific (then generic) extractors
function extractJobData(): JobData | null {
  const url = window.location.href;
  let result: JobData | null = null;

  if (url.includes('linkedin.com/jobs')) {
    result = extractLinkedInJob();
  } else if (url.includes('indeed.com')) {
    result = extractIndeedJob();
  } else if (url.includes('glassdoor.com')) {
    result = extractGlassdoorJob();
  } else if (url.includes('jobs.lever.co')) {
    result = extractLeverJob();
  } else if (url.includes('jobs.ashbyhq.com') || url.includes('ashby_jid')) {
    result = extractAshbyJob();
  } else if (url.includes('pinpointhq.com')) {
    result = extractPinpointJob();
  } else if (url.includes('greenhouse.io')) {
    result = extractGreenhouseJob();
  }

  if (!result || (!result.title && !result.description)) {
    result = extractGenericJob();
  }

  if (!result || (!result.title && !result.description)) {
    logger.debug('No job data found on this page');
    return null;
  }

  logger.info('Detected job:', result.title, 'at', result.company);
  return result;
}

function detectBoardType(url: string): string {
  if (url.includes('ashbyhq.com') || url.includes('ashby_jid')) return 'Ashby';
  if (url.includes('jobs.lever.co')) return 'Lever';
  if (url.includes('greenhouse.io') || url.includes('boards.greenhouse.io')) return 'Greenhouse';
  if (url.includes('workday.com')) return 'Workday';
  if (url.includes('linkedin.com')) return 'LinkedIn';
  if (url.includes('indeed.com')) return 'Indeed';
  if (url.includes('glassdoor.com')) return 'Glassdoor';
  if (url.includes('pinpointhq.com')) return 'Pinpoint';
  return 'Unknown';
}

// LinkedIn extraction — selectors updated for 2024/2025 DOM
function extractLinkedInJob(): JobData | null {
  try {
    const title = first(
      getText('.job-details-jobs-unified-top-card__job-title h1'),
      getText('h1.t-24'),
      getText('[data-test-id="top-card-title"]'),
      getText('.topcard__title'),
      getText('h1')
    );
    const company = first(
      getText('.job-details-jobs-unified-top-card__company-name a'),
      getText('.job-details-jobs-unified-top-card__primary-description-without-tagline a'),
      getText('[data-test-id="top-card-company-name"]'),
      getText('.topcard__org-name-link'),
      getText('.topcard__flavor a')
    );
    const description = first(
      getText('#job-details'),
      getText('.jobs-description-content__text'),
      getText('.show-more-less-html__markup'),
      getText('.jobs-box__html-content')
    );

    if (!title && !description) return null;
    return { title, company, description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Indeed extraction
function extractIndeedJob(): JobData | null {
  try {
    const title = first(
      getText('h1[data-testid="jobsearch-JobInfoHeader-title"]'),
      getText('h1.jobsearch-JobInfoHeader-title'),
      getText('h1')
    );
    const company = first(
      getText('[data-testid="jobsearch-JobInfoHeader-companyName"]'),
      getText('[data-testid="inlineHeader-companyName"]'),
      getText('.jobsearch-InlineCompanyRating a')
    );
    const description = first(
      getText('#jobDescriptionText'),
      getText('.jobsearch-jobDescriptionText')
    );

    if (!title && !description) return null;
    return { title, company, description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Glassdoor extraction
function extractGlassdoorJob(): JobData | null {
  try {
    const title = first(
      getText('[data-test="job-title"]'),
      getText('h1[data-test="job-title"]'),
      getText('h1')
    );
    const company = first(
      getText('[data-test="employer-name"]'),
      getText('[data-test="employerName"]')
    );
    const description = first(
      getText('[data-test="job-description"]'),
      getText('[data-test="description"]'),
      getText('.jobDescriptionContent')
    );

    if (!title && !description) return null;
    return { title, company, description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Lever extraction
function extractLeverJob(): JobData | null {
  try {
    const title = first(
      getText('h2[data-qa="posting-name"]'),
      getText('[data-qa="posting-name"]'),
      getText('h2')
    );
    const company = first(
      getText('[data-qa="posting-team-name"]'),
      // Company name is usually in the page title for Lever
      document.title.split('·')[1]
    );
    const description = first(
      getText('[data-qa="posting-description"]'),
      getText('.posting-description')
    );

    if (!title && !description) return null;
    return { title, company, description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Ashby extraction — handles both jobs.ashbyhq.com and company-hosted pages with ?ashby_jid=
function extractAshbyJob(): JobData | null {
  try {
    const title = first(
      getText('h1'),
      getText('[class*="JobTitle"]'),
      getText('[class*="job-title"]')
    );
    const company = first(
      getText('[data-test="company-name"]'),
      getText('[class*="CompanyName"]'),
      getText('[class*="company-name"]'),
      // Company name is often in the page title: "Role | Company | Ashby"
      document.title.split('|')[1]
    );
    const description = first(
      getText('[data-test="job-description"]'),
      getText('[class*="JobDescription"]'),
      getText('[class*="job-description"]'),
      getText('.ashby-job-posting-brief-description'),
      // Company-hosted Ashby pages often render description inside <main> or a content wrapper
      getText('[class*="posting-content"]'),
      getText('[class*="PostingContent"]'),
      getText('[class*="content"]'),
      getText('main')
    );

    if (!title && !description) return null;
    return { title, company: company?.trim() || '', description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Pinpoint HQ extraction
function extractPinpointJob(): JobData | null {
  try {
    const title = first(
      getText('h1[data-qa="job-title"]'),
      getText('h1.posting-headline'),
      getText('h1')
    );
    const company = first(
      getText('[data-qa="company-name"]'),
      getText('.company-name'),
      // Company name is often in the page title: "Role at Company | Pinpoint"
      document.title.split(' at ')[1]?.split('|')[0]
    );
    const description = first(
      getText('[data-qa="job-description"]'),
      getText('.posting-description'),
      getText('[class*="description"]'),
      getText('main')
    );

    if (!title && !description) return null;
    return { title, company: company?.trim() || '', description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Greenhouse extraction — handles job-boards.greenhouse.io and boards.greenhouse.io
// HTML structure (2024+): <main class="main job-post"> with <h1 class="section-header">
// inside .job__title, and description in <div class="job__description body">
function extractGreenhouseJob(): JobData | null {
  try {
    const title = first(
      getText('.job__title h1'),
      getText('.job__title'),
      getText('h1.app-title'),
      getText('.app-title'),
      getText('h1')
    );
    // Logo alt text: "Headspace Logo" → strip " Logo"
    const logoAlt = (document.querySelector('.logo img, img[alt*="Logo"]') as HTMLImageElement)?.alt || '';
    const logoCompany = logoAlt.replace(/\s*logo\s*/i, '').trim();
    // Page title: "Role at Company - Greenhouse" or "Role | Company | Greenhouse"
    const rawTitle = document.title || '';
    const fromTitle = rawTitle.match(/ at ([^|–\-]+?)(?:\s*[-–|]|\s*$)/i)?.[1]?.trim() || '';
    const company = first(logoCompany, fromTitle, getText('.company-name'));
    const description = first(
      getText('.job__description'),          // 2024+ Greenhouse: class="job__description body"
      getText('#content'),                   // older Greenhouse
      getText('.job-post__description'),
      getText('[class*="job-description"]'),
      getText('main')
    );
    if (!title && !description) return null;
    return { title, company: company || '', description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// Generic fallback — works on most job boards
function metaContent(name: string): string {
  const el = document.querySelector<HTMLMetaElement>(
    `meta[property="${name}"], meta[name="${name}"]`
  );
  return el?.content?.trim() || '';
}

// The first run of text inside an element, ignoring anything nested after it.
// An h1 often wraps the role title AND a pile of sibling chips (MongoDB packs all
// 17 office locations into its h1), and textContent glues them into one string —
// "Senior Software EngineerAtlanta; Austin; Baltimore; ...". That whole blob was
// being sent to Claude as the job title.
function firstTextLeaf(el: Element | null): string {
  if (!el) return '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const node = walker.nextNode();
  return node?.textContent?.trim() || '';
}

function extractGenericJob(): JobData | null {
  try {
    // 1. JSON-LD structured data — most reliable when present. Scan EVERY block:
    //    sites routinely emit Organization/BreadcrumbList first and the JobPosting
    //    later, and only checking the first script missed it entirely.
    const ldBlocks = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
    for (const block of ldBlocks) {
      try {
        const data = JSON.parse(block.textContent || '');
        const candidates = Array.isArray(data) ? data : [data, ...(data['@graph'] || [])];
        const job = candidates.find((d: any) => d?.['@type'] === 'JobPosting');
        if (job) {
          return {
            title: job.title || '',
            company: job.hiringOrganization?.name || metaContent('og:site_name') || '',
            description: job.description?.replace(/<[^>]+>/g, ' ').trim() || '',
            url: window.location.href
          };
        }
      } catch {}
    }

    // 2. Title — og:title is the cleanest source when a site publishes it, since
    //    it carries the role on its own. Fall back to the h1's own first text run
    //    before resorting to the whole h1 subtree.
    const title = first(
      metaContent('og:title'),
      firstTextLeaf(document.querySelector('h1[class*="job"], h1[class*="title"], h1[class*="position"]')),
      firstTextLeaf(document.querySelector('h1')),
      getText('h1[class*="job"]'),
      getText('h1[class*="title"]'),
      getText('h1[class*="position"]'),
      getText('h1')
    );

    // 3. Description — class-name hints → semantic HTML containers → structural heuristic.
    //    Sites like Tesla use utility/CSS-in-JS class names that don't contain "description",
    //    so we must not rely solely on class names.
    const description = first(
      getText('[class*="job-description"]'),
      getText('[class*="jobDescription"]'),
      getText('[id*="job-description"]'),
      getText('[id*="jobDescription"]'),
      getText('[class*="description"]'),
      getText('[role="main"]'),          // ARIA landmark — reliable across frameworks
      getText('main'),                   // HTML5 semantic — covers most modern sites
      getText('article'),                // sometimes used for job postings
      extractRichestContentBlock()       // last resort: content-density heuristic
    );

    if (!title && !description) return null;
    // Company was hardcoded to '' here, so every non-ATS careers site produced a
    // nameless job and the AI answer prompts were built without the employer's
    // name at all ("Detected job: ... at " in the console). og:site_name is what
    // these sites actually publish; the hostname is a decent last resort.
    const company = first(
      metaContent('og:site_name'),
      metaContent('application-name'),
      hostnameCompany(),
    );
    return { title, company, description, url: window.location.href };
  } catch (e) {
    return null;
  }
}

// "www.mongodb.com" → "Mongodb". Crude, but a plausible employer name beats an
// empty string when a site publishes no metadata at all.
function hostnameCompany(): string {
  const host = window.location.hostname.replace(/^www\./, '');
  const base = host.split('.')[0];
  if (!base || base.length < 2) return '';
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// Finds the most specific DOM element that is the primary content container,
// without returning a page-level wrapper that includes nav/header/footer noise.
// Strategy: score elements by <p>+<li> density, then descend to the most specific
// child that retains ≥80% of the parent score.
function extractRichestContentBlock(): string {
  const CHROME_SELECTOR = 'nav, header, footer, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]';

  function score(el: Element): number {
    if (el.closest(CHROME_SELECTOR)) return 0;
    const text = el.textContent?.trim() || '';
    if (text.length < 200) return 0;
    return el.querySelectorAll('p').length * 2 + el.querySelectorAll('li').length * 3;
  }

  // Start from the highest-scoring semantic container, or body as fallback
  let best: Element = document.body;
  let bestScore = 0;
  Array.from(document.querySelectorAll('main, article, section, [role="main"]')).forEach(el => {
    const s = score(el);
    if (s > bestScore) { bestScore = s; best = el; }
  });
  // If no semantic container beat body, scan all divs/sections
  if (best === document.body) {
    Array.from(document.querySelectorAll('section, div')).forEach(el => {
      const s = score(el);
      if (s > bestScore) { bestScore = s; best = el; }
    });
  }

  // Descend: prefer a child that retains ≥80% of the score (more specific = better)
  let changed = true;
  while (changed) {
    changed = false;
    Array.from(best.children).some(child => {
      const s = score(child);
      if (s >= bestScore * 0.8 && s > 0) {
        best = child; bestScore = s; changed = true; return true;
      }
      return false;
    });
  }

  if (best === document.body) return '';
  return best.textContent?.trim().replace(/\s+/g, ' ').slice(0, 10_000) || '';
}

function detectPageType(): 'jobPosting' | 'applicationForm' | 'unknown' {
  const result = detectJobPosting();

  logger.debug(`Page detection — confidence:${result.confidence}% details:${result.signals.jobDetails} form:${result.signals.applicationForm}`);

  // Strong job posting with extracted description
  if (result.confidence > 50 && result.jobData) {
    return 'jobPosting';
  }

  // Form clearly present
  if (result.signals.applicationForm > 15) {
    return 'applicationForm';
  }

  // Low-confidence either signal — let user provide description
  if (result.confidence > 50 && result.signals.applicationForm > 0) {
    return 'applicationForm';
  }

  return 'unknown';
}

// Returns true if this text input is the typing element inside a custom select component.
// React Select and similar libraries put role="combobox", aria-haspopup, aria-expanded
// directly on the typing input (not on a container), so we check both the input itself
// AND walk up ancestors for structural indicators.
function isCustomSelectInput(input: HTMLInputElement): boolean {
  if (input.getAttribute('aria-hidden') === 'true') return false;
  // Workday prompt widgets expose none of the generic signals below - see
  // isWorkdayPromptInput for why they need their own check.
  if (isWorkdayPromptInput(input)) return true;
  // Signals directly on the input (React Select, Downshift, Headless UI)
  if (
    input.getAttribute('role') === 'combobox' ||
    input.getAttribute('aria-haspopup') !== null ||
    input.hasAttribute('aria-expanded')
  ) return true;
  // Structural signal: nearest ancestor contains a dropdown indicator.
  //
  // The walk MUST stop at the first ancestor that wraps more than this one field.
  // querySelector searches an ancestor's whole subtree, so once the walk reaches a
  // shared row/section wrapper it starts finding indicators that belong to sibling
  // widgets. On MongoDB's embedded Greenhouse form that misfired on every plain
  // text field on the page — first_name, last_name, email, phone, LinkedIn — each
  // matched a `select__indicators` div three levels up that belongs to the Country
  // dropdown next to them, so all of them were skipped as "custom selects" and the
  // form filled almost nothing. A genuine custom select wraps exactly one input.
  let ancestor: Element | null = input.parentElement;
  for (let depth = 0; depth < 8 && ancestor && ancestor !== document.body; depth++) {
    if (countOwnFields(ancestor) > 1) break;
    if (ancestor.hasAttribute('aria-expanded')) return true;
    if (ancestor.getAttribute('role') === 'combobox') return true;
    if (ancestor.querySelector('[class*="indicator"]:not([aria-hidden="true"])')) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}

// Form controls inside `el` that a user could actually type into or choose from.
// Hidden inputs don't count: React Select renders one next to its visible input to
// carry the submitted value, and counting it would make every select look shared.
function countOwnFields(el: Element): number {
  return el.querySelectorAll('input:not([type=hidden]), textarea, select').length;
}

// Walk up from a text input to find the best clickable container for the custom select.
// Falls back to the nearest parent element if no decorated container is found.
function findCustomSelectContainer(input: HTMLInputElement): Element | null {
  if (input.getAttribute('aria-hidden') === 'true') return null;
  if (!isCustomSelectInput(input)) return null;

  // Same stop condition as isCustomSelectInput: never walk past the widget's own
  // wrapper into a shared row, or we'd hand back a container holding several
  // fields and click the wrong dropdown.
  let ancestor: Element | null = input.parentElement;
  for (let depth = 0; depth < 8 && ancestor && ancestor !== document.body; depth++) {
    if (countOwnFields(ancestor) > 1) break;
    if (ancestor.hasAttribute('aria-expanded')) return ancestor;
    if (ancestor.getAttribute('role') === 'combobox') return ancestor;
    if (ancestor.querySelector('[class*="indicator"]:not([aria-hidden="true"])')) return ancestor;
    ancestor = ancestor.parentElement;
  }
  // Input has combobox signals but no decorated container — use its direct parent.
  return input.parentElement;
}

// Returns all [role="option"] elements that are currently visible on screen.
function getVisibleRoleOptions(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).filter(opt => {
    if (opt.getAttribute('aria-hidden') === 'true') return false;
    const rect = opt.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });
}

// Open a custom select dropdown and click the best-matching option.
// Takes the typing input directly so we can use keyboard events (most reliable for React Select).
// Falls back to mousedown on the container if keyboard doesn't open the menu.
// keywords: ordered list — tries each against visible options, picks the first hit.
async function activateCustomSelect(
  typingInput: HTMLInputElement,
  container: Element,
  keywords: string[]
): Promise<boolean> {

  // Attempt 1: focus the input and press ArrowDown — this is how React Select
  // opens the menu in response to keyboard input (isTrusted is not required here).
  typingInput.focus();
  typingInput.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'ArrowDown', keyCode: 40, which: 40, bubbles: true, cancelable: true,
  }));

  await new Promise(r => setTimeout(r, 500));
  let options = getVisibleRoleOptions();

  if (!options.length) {
    // Attempt 2: mousedown on the container (React Select also opens on mousedown).
    // Fire mousedown BEFORE click — wrong order would open then immediately close.
    container.dispatchEvent(new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, view: window,
    }));
    container.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, view: window }));

    await new Promise(r => setTimeout(r, 500));
    options = getVisibleRoleOptions();
  }

  if (!options.length) {
    typingInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    typingInput.blur();
    return false;
  }

  let match: HTMLElement | undefined;
  for (const kw of keywords) {
    match = options.find(opt => matchesKeyword((opt.textContent || '').trim(), kw));
    if (match) break;
  }
  if (match) {
    match.click();
    return true;
  }

  // No match — close the dropdown cleanly.
  typingInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  typingInput.blur();
  return false;
}

// ─── Shared option-matching helpers ──────────────────────────────────────────

// Fuzzy option text matching used by both native <select> and custom dropdowns.
// Tries: exact → starts-with → contains → "prefer not" synonym group.
function matchesKeyword(optionText: string, keyword: string): boolean {
  const text = optionText.toLowerCase().trim();
  const k = keyword.toLowerCase().trim();
  if (!k || !text) return false;
  if (text === k) return true;
  if (text.startsWith(k)) return true;
  if (text.includes(k)) return true;
  // All "prefer not / decline / don't wish" variants are treated as equivalent
  if (/^(prefer.?not|decline|i.?don.?t wish|do not wish|choose not|not wish|i prefer not)/i.test(k)) {
    return /prefer.?not|decline|don.?t wish|do not wish|choose not|not wish to|i prefer not/i.test(text);
  }
  return false;
}

// Convert a stored resume value to the keyword used for option matching.
function toMatchKeyword(value: string): string {
  if (!value) return '';
  const v = value.toLowerCase().trim();
  if (v === 'prefer_not_to_say') return 'prefer not to say';
  return v;
}

// ─── Compliance keyword maps ──────────────────────────────────────────────────
// Each stored enum value maps to ordered keyword phrases. The filling logic tries
// them in priority order; the first option text that includes the phrase wins.

const VETERAN_KEYWORDS: Record<string, string[]> = {
  not_a_veteran:               ['not a protected veteran', 'not a veteran', 'i am not'],
  protected_veteran:           ['one or more classifications', 'i identify as', 'protected veteran'],
  disabled_veteran:            ['disabled veteran'],
  recently_separated_veteran:  ['recently separated'],
  active_duty_wartime_veteran: ['active duty wartime', 'campaign badge'],
  armed_forces_medal_veteran:  ['armed forces service medal', 'service medal'],
  prefer_not_to_say:           ["don't wish", 'do not wish', 'prefer not', 'decline', 'i don\'t want'],
};

const DISABILITY_KEYWORDS: Record<string, string[]> = {
  yes_have_disability: ['yes, i have', 'have had one', 'i have a disability'],
  no_disability:       ["i don't have", 'i do not have', 'no, i do not', "no, i don't"],
  prefer_not_to_say:   ["don't wish", 'do not wish', 'prefer not', 'decline'],
};

const GENDER_KEYWORDS: Record<string, string[]> = {
  male:              ['male', 'man'],
  female:            ['female', 'woman'],
  non_binary:        ['non-binary', 'nonbinary', 'non binary', 'gender non-conforming', 'genderqueer'],
  prefer_not_to_say: ['decline', 'prefer not', "don't wish", 'do not wish', 'withhold'],
  self_describe:     ['self-describe', 'self describe', 'other (describe)', 'write in'],
};

const RACE_KEYWORDS: Record<string, string[]> = {
  american_indian_alaskan_native:   ['american indian', 'alaskan native', 'alaska native'],
  asian:                            ['asian'],
  black_african_american:           ['black', 'african american'],
  hispanic_latino:                  ['hispanic', 'latino', 'latina'],
  white:                            ['white', 'caucasian'],
  native_hawaiian_pacific_islander: ['native hawaiian', 'pacific islander'],
  two_or_more_races:                ['two or more', 'multiracial', 'mixed'],
  prefer_not_to_say:                ['decline', 'prefer not', "don't wish", 'do not wish'],
};

const LGBTQ_KEYWORDS: Record<string, string[]> = {
  heterosexual:    ['heterosexual', 'straight'],
  gay_lesbian:     ['gay', 'lesbian'],
  bisexual:        ['bisexual'],
  prefer_not_to_say: ['decline', 'prefer not', "don't wish"],
};

// Returns the fill target for well-known demographic/legal fields, or null if unknown.
// Keywords is an ordered array — callers try each in sequence and use the first match.
// Returning null means "skip this field entirely" (e.g., LGBTQ when user opted out).
// categoryKeywords is optional — only used by the Workday nested-dropdown fallback
// (activateNestedWorkdaySelect) when the target option lives inside a category
// submenu rather than being directly selectable (see workday.ts).
function getKnownFieldValue(hint: string, resumeData: any): { keywords: string[]; label: string; categoryKeywords?: string[] } | null {
  const c = resumeData?.compliance;
  const p = resumeData?.personal;
  const vd = resumeData?.voluntaryDisclosure;

  // ── Work Authorization ───────────────────────────────────────────────────────
  // Combined "authorized AND no sponsorship needed" question (rare)
  if (/authoriz.*work|work.*authoriz|legally.*work|legal.*right.*work/i.test(hint) &&
      /sponsor/i.test(hint)) {
    const auth = c?.workAuthorization?.isAuthorized ?? p?.workAuthorization ?? true;
    const reqNow = c?.workAuthorization?.requiresSponsorshipNow ?? p?.requiresSponsorship ?? false;
    const answer = (auth && !reqNow) ? 'yes' : 'no';
    return { keywords: [answer], label: 'Work Auth (combined)' };
  }

  if (/authoriz.*work|work.*authoriz|legally.*work|legal.*right.*work|right.?to.?work|work.?permit|eligible.*work|work.?eligib|permitted.*work|can.*legally.*work|able.*legally.*work/i.test(hint)) {
    const val = c?.workAuthorization?.isAuthorized ?? p?.workAuthorization ?? true;
    return { keywords: [val ? 'yes' : 'no'], label: 'Work Authorization' };
  }

  // ── Visa Sponsorship ─────────────────────────────────────────────────────────
  // "now" or "currently" → use requiresSponsorshipNow; "future" → requiresSponsorshipFuture
  if (/(?:visa|employment|work|immigration).*sponsor|sponsor.*(?:visa|employment|work)|require.*sponsor|need.*sponsor|sponsorship.*(?:employ|work|visa)/i.test(hint)) {
    const isFuture = /future|will.*need|anticipat/i.test(hint);
    const isNow    = /now|current|presently/i.test(hint);
    let val: boolean;
    if (isFuture && isNow) {
      // "now OR in the future" — yes if either one applies.
      val = !!(c?.workAuthorization?.requiresSponsorshipNow ?? p?.requiresSponsorship)
         || !!(c?.workAuthorization?.requiresSponsorshipFuture ?? p?.requiresSponsorship);
    } else if (isFuture) {
      val = c?.workAuthorization?.requiresSponsorshipFuture ?? p?.requiresSponsorship ?? false;
    } else {
      val = c?.workAuthorization?.requiresSponsorshipNow ?? p?.requiresSponsorship ?? false;
    }
    return { keywords: [val ? 'yes' : 'no'], label: 'Visa Sponsorship' };
  }

  // ── Military Spouse ──────────────────────────────────────────────────────────
  // Not a veteran-status question (that one asks about the applicant's own
  // service), so it gets its own rule ahead of the veteran regex.
  if (/military.{0,10}spouse|spouse.{0,30}(?:military|armed forces|service member)/i.test(hint)) {
    return { keywords: ['no'], label: 'Military Spouse' };
  }

  // ── AI / automated review consent ────────────────────────────────────────────
  // "Visa may use automated tools such as AI to support review of your
  // application" with Opt-In / Opt-Out. Always opt in — same shape as SMS
  // consent, so it shares consentKeywords.
  if (/\bai\b|artificial intelligence|automated (?:tool|decision|processing|system)/i.test(hint) &&
      /opt.?(?:in|out)|consent|agree|\ballow\b|permit|review.{0,40}application|application.{0,40}review/i.test(hint)) {
    return { keywords: consentKeywords(true), label: 'AI Review Consent' };
  }

  // ── Veteran Status ────────────────────────────────────────────────────────────
  if (/veteran|military.?status|protected.?veteran|armed.?force|vevraa|military.?service|served.*u\.?s|have.*served/i.test(hint)) {
    const status = c?.veteranStatus ?? (vd?.veteranStatus ? 'not_a_veteran' : null);
    if (!status) return null;
    return { keywords: VETERAN_KEYWORDS[status] ?? ['prefer not'], label: 'Veteran Status' };
  }

  // ── Disability Status ─────────────────────────────────────────────────────────
  if (/disabilit|differently.?able|physical.*mental.*impairment|section.?503|ada.*disabilit/i.test(hint)) {
    const status = c?.disabilityStatus ?? (vd?.disabilityStatus === 'yes' ? 'yes_have_disability' : vd?.disabilityStatus === 'no' ? 'no_disability' : c ? 'prefer_not_to_say' : null);
    if (!status) return null;
    return { keywords: DISABILITY_KEYWORDS[status] ?? ['prefer not'], label: 'Disability Status' };
  }

  // ── Gender ────────────────────────────────────────────────────────────────────
  if (/\bgender\b|\bgender.?identity\b|\bsex\b/i.test(hint) && !/sex.*offend|sex.*harass/i.test(hint)) {
    const gender = c?.genderIdentity ?? (vd?.gender ? (vd.gender === 'non-binary' ? 'non_binary' : vd.gender) : null);
    if (!gender) return null;
    return { keywords: GENDER_KEYWORDS[gender] ?? ['prefer not'], label: 'Gender' };
  }

  // ── Hispanic / Latino ─────────────────────────────────────────────────────────
  if (/hispanic|latina?o|spanish.?origin/i.test(hint)) {
    if (c) {
      const val = c.isHispanicLatino;
      if (val === undefined) return null;
      return { keywords: [val ? 'yes' : 'no'], label: 'Hispanic/Latino' };
    }
    if (vd?.hispanicLatino) {
      return { keywords: [toMatchKeyword(vd.hispanicLatino)], label: 'Hispanic/Latino' };
    }
    return null;
  }

  // ── Race / Ethnicity ──────────────────────────────────────────────────────────
  if (/\brace\b|\bracial\b|\bethnicity\b|\bethnic\b/i.test(hint) && !/hispanic|latino/i.test(hint)) {
    const race = c?.raceEthnicity ?? (vd?.race ? 'prefer_not_to_say' : null);
    if (!race) return null;
    return { keywords: RACE_KEYWORDS[race] ?? ['prefer not'], label: 'Race/Ethnicity' };
  }

  // ── LGBTQ+ / Sexual Orientation ───────────────────────────────────────────────
  if (/sexual.?orientation|lgbtq/i.test(hint)) {
    // null means user chose to skip — return null so the field is not filled
    if (!c || c.lgbtqIdentity === null || c.lgbtqIdentity === undefined) return null;
    return { keywords: LGBTQ_KEYWORDS[c.lgbtqIdentity] ?? ['prefer not'], label: 'Sexual Orientation' };
  }

  // ── Previously Employed At This Company ───────────────────────────────────────
  // "Have you previously worked for / are you currently working for [Company]?"
  // Too risky to let AI guess — a wrong "Yes" here can sink an application. The
  // question text always names the employer, so match it against the candidate's
  // own work history instead of asking Claude to invent an answer.
  if (/previously.{0,15}(?:worked|employ)|worked.{0,15}previously|(?:current|former)\s+(?:employee|contractor)\s+of|currently\s+(?:working|employed).{0,20}for\b/i.test(hint)) {
    const workHistory: any[] = resumeData?.workHistory || [];
    const workedThere = workHistory.some(w => {
      const co = (w?.company || '').trim().toLowerCase();
      return co.length > 2 && hint.includes(co);
    });
    return { keywords: [workedThere ? 'yes' : 'no'], label: 'Previously Employed At This Company' };
  }

  // ── Relocation / Commute ──────────────────────────────────────────────────────
  if (/relocat/i.test(hint)) return { keywords: [p?.willingToRelocate ? 'yes' : 'no'], label: 'Relocation' };
  if (/commut/i.test(hint)) return { keywords: [p?.ableToCommute ? 'yes' : 'no'], label: 'Commute' };

  // ── City / Location (for combobox-style autocomplete fields) ─────────────────
  const loc2 = typeof p?.location === 'object' ? p.location : { city: '', state: '', country: '' };
  if (/\bcity\b|\bcurrent.*city\b/i.test(hint) && !/state|country/i.test(hint) && loc2?.city) {
    return { keywords: [loc2.city], label: 'City' };
  }
  if (/\blocation\b/i.test(hint) && !/job.*location|role.*location|(?:remote|hybrid|on.?site)\b/i.test(hint) && (loc2?.city || loc2?.state)) {
    const locStr = [loc2.city, loc2.state].filter(Boolean).join(', ');
    return { keywords: [locStr, loc2.city].filter(Boolean), label: 'Location' };
  }

  // ── Phone Device Type (Workday: "Personal Mobile" / "Personal Landline") ─────
  if (/phone.{0,10}(?:type|device)|device.?type/i.test(hint)) {
    const dt = p?.phoneDeviceType;
    if (!dt) return null; // no preference set in Settings — leave the field alone
    return { keywords: [dt === 'landline' ? 'landline' : 'mobile'], label: 'Phone Device Type' };
  }

  // ── Referral / "Hear about us" ────────────────────────────────────────────────
  // Match label text OR field name/id attributes like referral_source, source_id, how_heard
  if (/hear.*about|how.*hear|how.*find.*(?:us|job|role|position|opening)|referral|refer.*source|source.*refer|learn.*about.*(?:role|job|opening|us|position|opportunit)/i.test(hint)) {
    // categoryKeywords: Workday nests this under a "Social Media/Job Board"
    // category rather than listing LinkedIn as a top-level option — see
    // activateNestedWorkdaySelect in workday.ts.
    return { keywords: ['linkedin'], label: 'Referral Source', categoryKeywords: ['social media', 'job board'] };
  }

  return null;
}

// Fill native <select> elements using the known-field registry plus resume data.
// `only`: scopes this to a single Refill of one <select> (see refillField), and
// forces the write even if the select already has a value — the whole point of a
// manual refill is overriding whatever the site's own autofill left behind. The
// page-wide pass (only omitted) keeps its original "don't overwrite" behavior.
function fillSelectElements(resumeData: any, only?: HTMLSelectElement): FieldLogEntry[] {
  const logs: FieldLogEntry[] = [];
  const selects = only ? [only] : Array.from(document.querySelectorAll<HTMLSelectElement>('select'));
  const forced = !!only;

  selects.forEach(select => {
    if (select.disabled) return;
    // Skip selects already set to a non-placeholder option — not for a forced Refill
    if (!forced && select.value.trim()) return;
    const hint = getFieldHint(select);
    const label = getFieldLabel(select);

    const known = getKnownFieldValue(hint, resumeData);
    if (!known) {
      logs.push({ fieldName: select.name, fieldType: 'select', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: false, value: null, reason: 'No matching pattern for select' });
      return;
    }

    let matchingOption: HTMLOptionElement | undefined;
    for (const kw of known.keywords) {
      matchingOption = Array.from(select.options).find(o => matchesKeyword(o.text, kw));
      if (matchingOption) break;
    }

    if (matchingOption) {
      select.value = matchingOption.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      logger.debug(`✓ Select "${label}" (${known.label}) → "${matchingOption.text}"`);
      const fieldLog: FieldLogEntry = { fieldName: select.name, fieldType: 'select', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: true, value: matchingOption.text, reason: null };
      if (!forced) fieldLog.refillId = registerNonAiRefillTarget({ kind: 'select', el: select });
      logs.push(fieldLog);
    } else {
      logs.push({ fieldName: select.name, fieldType: 'select', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: false, value: null, reason: `No option matched [${known.keywords.join(', ')}] for ${known.label}` });
    }
  });

  return logs;
}

// The ONE function that writes text into any page field.
// INPUT/TEXTAREA: uses the prototype value-setter so React/Vue synthetic events fire.
//   opts.selectionStart + selectionEnd: splice-replace the selected region (toolbar format-in-place).
//   No opts: replace the entire value (form-fill path).
// contentEditable: restores opts.range then uses execCommand('insertText').
interface ApplyValueOpts { range?: Range; selectionStart?: number; selectionEnd?: number }
function applyValueToField(el: HTMLElement, value: string, opts?: ApplyValueOpts): void {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    let finalValue = value;
    if (opts?.selectionStart !== undefined && opts.selectionEnd !== undefined) {
      finalValue =
        el.value.slice(0, opts.selectionStart) + value + el.value.slice(opts.selectionEnd);
    }
    const proto = el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, finalValue);
    else el.value = finalValue;
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (el.isContentEditable) {
    const sel = window.getSelection();
    if (!sel) return;
    if (opts?.range) {
      sel.removeAllRanges();
      sel.addRange(opts.range);
    }
    document.execCommand('insertText', false, value);
  }
}

// Get a combined "hint" string from all identifiers on a field
function getFieldHint(el: HTMLElement): string {
  const parts: string[] = [];

  // Associated <label>
  const id = el.id;
  if (id) {
    const label = document.querySelector(`label[for="${id}"]`);
    if (label) parts.push(label.textContent || '');
  }
  const parentLabel = el.closest('label');
  if (parentLabel) parts.push(parentLabel.textContent || '');

  // Attributes
  for (const attr of ['aria-label', 'aria-labelledby', 'placeholder', 'name', 'id', 'autocomplete']) {
    const v = el.getAttribute(attr);
    if (v) parts.push(v);
  }

  // Walk up ancestors, but at each level only look at siblings immediately adjacent to
  // el's own branch — never the first <label> anywhere in that ancestor's subtree. A
  // shared ancestor (flat form, fieldset with no per-field wrapper div) can hold many
  // fields' labels; grabbing the first one in document order silently attaches a
  // DIFFERENT question's label to this field (confirmed live: a "why are you a good
  // fit" textarea picked up a sibling "how did you hear about us" label this way).
  let branch: Element = el;
  let ancestor = el.parentElement;
  for (let i = 0; i < 4 && ancestor; i++) {
    const found = nearestSiblingLabel(branch, parentLabel);
    if (found) {
      const t = found.textContent?.trim();
      if (t) parts.push(t);
    }
    branch = ancestor;
    ancestor = ancestor.parentElement;
  }

  return parts.join(' ').toLowerCase().replace(/[*:]/g, ' ');
}

// How deep to look INSIDE a single sibling for a wrapped label (e.g. a label-wrapper
// div sitting next to an input-wrapper div). Bounded on purpose: this is depth into
// one sibling, never breadth across a shared ancestor's whole subtree — that breadth
// is exactly what caused the original "grabbed a distant/wrong label" bug.
const SIBLING_LABEL_SEARCH_DEPTH = 2;

// Looks for exactly one <label> within `root` (root included), up to `maxDepth`
// levels deep. Returns null on zero OR more than one match — an ambiguous sibling
// (e.g. one that itself wraps several fields' worth of labels) is treated as "no
// answer" rather than guessing which one belongs to `branch`.
function findSoleLabel(root: Element, maxDepth: number): Element | null {
  if (root.tagName === 'LABEL') return root;
  if (maxDepth <= 0) return null;
  // A sibling that itself contains a form control is almost certainly a DIFFERENT
  // field's wrapper (e.g. a sibling question block reached via the outer ancestor
  // walk, not a label-only wrapper paired with ours) — never descend into it. Without
  // this, the ancestor walk in getFieldHint/getFieldLabel can hop up to a shared
  // grandparent and confidently "find" a neighboring field's unambiguous label,
  // reintroducing the original cross-field bug through a different door (caught live
  // by a fixture with two adjacent fully-wrapped fields before this guard existed).
  if (root.querySelector('input, textarea, select, button')) return null;
  let found: Element | null = null;
  for (const child of Array.from(root.children)) {
    const inChild = findSoleLabel(child, maxDepth - 1);
    if (inChild) {
      if (found && found !== inChild) return null; // more than one candidate — bail
      found = inChild;
    }
  }
  return found;
}

// Finds the label belonging to `branch`: checks whether a sibling immediately
// adjacent to it (preceding first, then following) IS a label, or unambiguously
// WRAPS one within a small bounded depth (a wrapper div around just the label,
// sitting next to an equally-wrapped input — e.g. `<div class="label-wrap"><label/>
// </div><div class="input-wrap"><input/></div>`). Never searches beyond the sibling
// itself, so a large shared ancestor holding many fields' labels still can't leak
// across — only the label immediately next to THIS field is ever considered, and an
// ambiguous sibling (more than one label inside it) is skipped rather than guessed.
function nearestSiblingLabel(branch: Element, exclude?: Element | null): Element | null {
  let sib: Element | null = branch.previousElementSibling;
  while (sib) {
    const found = findSoleLabel(sib, SIBLING_LABEL_SEARCH_DEPTH);
    if (found && found !== exclude) return found;
    sib = sib.previousElementSibling;
  }
  sib = branch.nextElementSibling;
  while (sib) {
    const found = findSoleLabel(sib, SIBLING_LABEL_SEARCH_DEPTH);
    if (found && found !== exclude) return found;
    sib = sib.nextElementSibling;
  }
  return null;
}

function getFieldLabel(el: HTMLElement): string {
  const id = el.id;
  if (id) {
    const label = document.querySelector(`label[for="${id}"]`);
    if (label?.textContent?.trim()) return label.textContent.trim();
  }
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) return ariaLabel;
  // Walk up ancestors, checking only siblings adjacent to el's own branch at each
  // level (see getFieldHint/nearestSiblingLabel) rather than the first <label>
  // anywhere in the whole subtree.
  let branch: Element = el;
  let ancestor = el.parentElement;
  for (let i = 0; i < 4 && ancestor; i++) {
    const label = nearestSiblingLabel(branch);
    if (label?.textContent?.trim()) return label.textContent.trim();
    branch = ancestor;
    ancestor = ancestor.parentElement;
  }
  return el.getAttribute('placeholder') || '';
}

// Extracted so a single-field Refill can build the exact same pattern-matching
// rules fresh from current resume data, without re-running the whole form pass.
// `intentionallyBlank` marks a mapping that exists only to CLAIM a field so a
// broader pattern further down cannot take it. Matching one and writing nothing
// is the correct outcome, so it is not reported as an unfilled field.
function buildFieldMappings(resumeData: any): Array<{ patterns: RegExp; value: string; label: string; intentionallyBlank?: boolean }> {
  const p = resumeData.personal;
  const loc = typeof p.location === 'object' ? p.location : { city: '', state: '', country: '', addressLine1: '', zipCode: '' };
  const fullName = `${p.firstName} ${p.lastName}`.trim();

  return [
    { patterns: /first.?name|given.?name|fname/,                value: p.firstName,   label: 'First Name' },
    // Must precede Last Name and the \bname\b fallback below. Workday renders
    // First / Middle / Last as siblings, so the middle-name field's hint picks
    // up the neighbouring "Last Name" label and the surname was being written
    // into it (seen live on Visa: Middle Name = "Saxena"). Claiming it with an
    // empty value leaves the field blank, which is correct — the resume schema
    // has no middle name.
    { patterns: /middle.?name|middle.?initial/,                  value: '',            label: 'Middle Name', intentionallyBlank: true },
    { patterns: /last.?name|family.?name|surname|lname/,         value: p.lastName,    label: 'Last Name' },
    // Negative lookahead excludes third-party-name questions ("please provide their
    // name and affiliation" for a referral, emergency contact, reference, etc.) —
    // \bname\b alone is too broad and was filling the candidate's own name into
    // "did someone refer you?" fields, pre-empting the AI open-ended pass.
    { patterns: /^(?!.*(?:refer|emergency contact|their name)).*(?:full.?name|your.?name|\bname\b|applicant.?name)/, value: fullName, label: 'Full Name' },
    { patterns: /e.?mail/,                                       value: p.email,       label: 'Email' },
    // Negative lookahead excludes "Phone Extension" — the plain \bphone\b match
    // was filling the applicant's full phone number into an unrelated extension
    // field that should stay empty when there's no extension on file.
    // Excludes "Phone Extension" and Workday's "Phone Device Type" — both match a
    // bare /phone/ and neither wants the phone number. Writing the number into
    // Phone Device Type made Workday report "Invalid id for field" and clear the
    // selection back to "Select One" (reproduced live on Visa).
    { patterns: /^(?!.*(?:extension|\bext\b|device.?type|phone.?type)).*(?:phone|telephone|mobile|cell|\btel\b)/, value: p.phone, label: 'Phone' },
    { patterns: /city/,                                          value: loc.city,      label: 'City' },
    { patterns: /\bstate\b|\bprovince\b/,                        value: loc.state,     label: 'State' },
    { patterns: /country/,                                       value: loc.country,   label: 'Country' },
    // Must come before the generic Location/Address fallback below — Workday
    // groups City/State/Postal Code/Address Line 1 under a shared "Address"
    // section heading, which was bleeding into the postal code field's hint and
    // getting it filled with "city, state" text instead of a real zip code.
    { patterns: /postal.?code|zip.?code|\bzip\b/,                value: loc.zipCode || '', label: 'Postal/Zip Code' },
    { patterns: /address.{0,4}line.{0,4}1\b|street.?address/,    value: loc.addressLine1 || '', label: 'Address Line 1' },
    // Address Line 2 and County both fell through to the generic Location
    // fallback below and got filled with "Austin, TX, United States" on a live
    // Workday form. Claim them here with empty values so the fallback cannot
    // reach them: there is no second address line in the resume schema, and
    // County is not something we can answer. A matched-but-empty mapping leaves
    // the field blank and stops any later pattern from matching it.
    { patterns: /address.{0,4}line.{0,4}2\b|\bapt\b|\bsuite\b|\bunit\b/, value: '',     label: 'Address Line 2', intentionallyBlank: true },
    { patterns: /\bcounty\b/,                                    value: '',            label: 'County', intentionallyBlank: true },
    // URL fields must be claimed BEFORE the broad Location/Address fallback.
    // getFieldHint includes the element id, and Workday names its website rows
    // "webAddress-N--url" — the "Address" in that id matched /location|address/
    // and wrote "Austin, TX, United States" into four required URL boxes, each
    // then failing with "Invalid URL" (seen live on Visa). A bare "url" also has
    // to match here, since the old pattern only knew portfolio/website.
    { patterns: /linkedin/,                                      value: resumeData.onlinePresence?.linkedinUrl || '', label: 'LinkedIn' },
    { patterns: /github/,                                        value: resumeData.onlinePresence?.githubUrl || '',   label: 'GitHub' },
    { patterns: /portfolio|website|web.?address|personal.?url|\burl\b/, value: resumeData.onlinePresence?.portfolioUrl || '', label: 'Portfolio' },
    // Deliberately broad, and therefore kept after every specific address/URL
    // field above — it must never win over one of them.
    { patterns: /location|address/,                              value: [loc.city, loc.state, loc.country].filter(Boolean).join(', '), label: 'Location' },
    { patterns: /salary|compensation|pay|expected/,              value: resumeData.commonQuestions?.expectedSalary || '', label: 'Expected Salary' },
    { patterns: /notice.?period/,                                 value: resumeData.commonQuestions?.noticePeriod || '', label: 'Notice Period' },
    { patterns: /start.?date|(?:ideal|preferred|target|expected|earliest|desired).*start.?date|when.*(?:can|could).*you.*start|available.*start|start.*availab/,
                                                                  value: resumeData.commonQuestions?.availableStartDate || resumeData.commonQuestions?.noticePeriod || '', label: 'Available Start Date' },
    { patterns: /\bavailability\b/,                               value: resumeData.commonQuestions?.availableStartDate || resumeData.commonQuestions?.noticePeriod || '', label: 'Availability' },
    { patterns: /summary|about.?you|profile|objective/,          value: resumeData.profileSummary || '',             label: 'Profile Summary' },
  ];
}

// Runs `mappings` against one text/textarea field and applies the first match.
// Shared by fillApplicationForm's page-wide pass and refillPatternTextField's
// single-field Refill — same rule set, same write path, just scoped differently.
function matchPatternField(
  input: HTMLInputElement | HTMLTextAreaElement,
  mappings: Array<{ patterns: RegExp; value: string; label: string; intentionallyBlank?: boolean }>
): FieldLogEntry {
  const hint = getFieldHint(input);
  const fieldLog: FieldLogEntry = {
    fieldName: (input as any).name || input.id || '',
    fieldType: (input as HTMLInputElement).type || input.tagName.toLowerCase(),
    fieldLabel: getFieldLabel(input),
    fieldHint: input.placeholder || '',
    filled: false,
    value: null,
    reason: null,
  };

  for (const { patterns, value, label, intentionallyBlank } of mappings) {
    if (patterns.test(hint)) {
      if (!value) {
        // Some mappings exist purely to CLAIM a field so a broader pattern below
        // cannot grab it (Middle Name, Address Line 2, County). Leaving those
        // blank is the correct outcome, not a failure — reporting it would put
        // them in the sidebar's "Needs attention" list every single fill.
        fieldLog.reason = intentionallyBlank
          ? null
          : `Pattern matched "${label}" but no value in resume`;
        logger.debug(`✗ No value — matched "${label}" — hint: "${hint.slice(0, 80)}"`);
        return fieldLog;
      }
      applyValueToField(input, value);
      fieldLog.filled = true;
      fieldLog.value = value;
      logger.debug(`✓ Filled "${label}" — hint: "${hint.slice(0, 80)}"`);
      return fieldLog;
    }
  }

  fieldLog.reason = 'No matching pattern';
  logger.debug(`✗ No match — hint: "${hint.slice(0, 120)}"`);
  return fieldLog;
}

// Single-field Refill for a pattern-matched (non-AI) text/textarea field — fetches
// current resume data fresh (mirrors the "jae_fill_triggered" handler below) rather
// than trusting a snapshot taken at the original fill time.
async function refillPatternTextField(el: HTMLInputElement | HTMLTextAreaElement): Promise<FieldLogEntry | null> {
  const resumeData = await getStoredResumeData();
  if (!resumeData?.personal) return null;
  return matchPatternField(el, buildFieldMappings(resumeData));
}

function getStoredResumeData(): Promise<any> {
  return new Promise(resolve => chrome.storage.local.get(['resume'], (r: any) => resolve((r as any).resume || null)));
}

// Fill form fields based on form type detected
// `overwriteExisting` decides whether a field that already has a value gets
// rewritten. "Fill this application" passes true — the user's instruction is
// that a full fill starts from scratch, and per-field control belongs to the
// sidebar's Refill button.
//
// NOTE: this reverses the blanket skip added in 3d9353b ("Skip already-filled
// fields — fixes Greenhouse overwrite"). That guard existed because the fill ran
// BEFORE the resume PDF was attached, so the site's own autofill could land on
// top of our values and we would fight it. runFill has since been reordered to
// attach the PDF first and wait RESUME_AUTOFILL_SETTLE_MS, so our writes land
// last and the original race is addressed by ordering rather than by refusing to
// write. The motivating case for overwriting is Workday's "Autofill with Resume",
// which pre-fills mangled dates and formatting that a fill must be able to
// replace.
// Every text/textarea control a fill pass is willing to write to. Also used to
// judge whether a frame is worth filling at all (see isFillableFrame).
const FILLABLE_SELECTOR =
  'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=search]), textarea';

// ── Which frame runs the fill ─────────────────────────────────────────────────
// The manifest sets all_frames:true, so this script is live in every frame of the
// tab — but until now the fill only ever ran in the top frame. That silently broke
// every careers site that embeds its ATS in an iframe. MongoDB is the reference
// case: mongodb.com/careers/jobs/<id> holds ONE stray input in the top document
// and puts all 34 real fields inside #grnhse_iframe → job-boards.greenhouse.io.
// The fill reported "Filled 0/1 fields" and never touched the actual form.
//
// So the trigger now reaches every frame and each frame decides for itself
// whether it is holding the application.
const NOISE_FRAME_URL = /recaptcha|hcaptcha|gstatic|doubleclick|googletagmanager|google-analytics|optimizely|googleapis\.com\/static|cookielaw|onetrust|facebook\.com|\/pixel/i;

// Three is deliberately low: a single-question step (Workday renders one field at
// a time on some steps) should still fill. It is only there to rule out frames
// whose one input is a search box or a captcha token holder.
const MIN_FRAME_FIELDS = 3;

function countFillableFields(): number {
  return document.querySelectorAll(FILLABLE_SELECTOR).length;
}

// True when the top document embeds something big enough to plausibly BE the
// application form. Used to stop the top frame from filling (and from posting a
// useless "0 of 1 fields" notification over the real form) when the form clearly
// lives one level down. Deliberately synchronous and structural — the top frame
// cannot read a cross-origin child's field count.
function hasFormBearingChildFrame(): boolean {
  return Array.from(document.querySelectorAll('iframe')).some(f => {
    if (NOISE_FRAME_URL.test(f.src || '')) return false;
    return f.clientWidth > 200 && f.clientHeight > 200;
  });
}

function isFillableFrame(): boolean {
  if (NOISE_FRAME_URL.test(window.location.href)) return false;
  const n = countFillableFields();
  if (n >= MIN_FRAME_FIELDS) return true;
  // Below the threshold only the top frame may still fill, and only when no child
  // frame is a better candidate — otherwise both frames would fill and the sidebar
  // would get two competing "complete" events.
  return window === window.top && n > 0 && !hasFormBearingChildFrame();
}

// ── Multi-page applications ───────────────────────────────────────────────────
// A fill used to be a one-shot action: it filled whatever was on screen and then
// the extension stopped paying attention. On a wizard — Workday's six steps,
// Greenhouse's multi-page applications, iCIMS — advancing a step left the
// sidebar showing the previous page's results with no way to say "this is a new
// page, fill it". formSteps.ts watches for that; everything below is the wiring
// that turns a detected step change into a prompt the user can act on.

// Steps this frame has already run a fill on, so going back to a finished step
// doesn't nag, and so the sidebar can show a per-step history.
const filledStepKeys = new Set<string>();
let currentStep: StepDescriptor | null = null;

function stepPayload(step: StepDescriptor) {
  return {
    stepKey:           step.key,
    stepLabel:         step.label,
    stepIndex:         step.index,
    stepTotal:         step.total,
    fieldCount:        step.fieldCount,
    needsResumeUpload: step.needsResumeUpload,
    alreadyFilled:     filledStepKeys.has(step.key),
  };
}

function initStepWatcher(): void {
  // Workday names its steps precisely; everywhere else formSteps falls back to
  // generic wizard heuristics.
  registerStepLabelProvider(workdayStepLabel);

  startStepWatcher((next) => {
    // Only the frame holding the application speaks. Without this, a marketing
    // iframe re-rendering would announce a "new page" over the real form.
    if (!isFillableFrame()) return;
    currentStep = next;
    emitFillProgress({ type: 'step', ...stepPayload(next) });
  });

  currentStep = describeCurrentStep();
}

function fillApplicationForm(resumeData: any, overwriteExisting = false): FillResult {
  const emptyResult: FillResult = { fields: [], jobTitle: '', company: '', boardType: detectBoardType(window.location.href) };
  const p = resumeData?.personal;
  if (!p) {
    showFillNotification(0, 0, 'No resume data — save your resume in settings first.');
    return emptyResult;
  }

  const mappings = buildFieldMappings(resumeData);

  const inputs = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FILLABLE_SELECTOR);

  let filledCount = 0;
  const fieldLogs: FieldLogEntry[] = [];

  const onWorkday = isWorkdayPage();

  const inDevMode = isDev();
  const devConfig = inDevMode ? getDevConfig() : null;

  if (inDevMode) {
    console.log('%c[DEV] Form filling started', 'color:#ff9800;font-weight:bold');
    if (devConfig?.testOnlyField) {
      console.log(`%c[DEV] Filtering to fields matching: "${devConfig.testOnlyField}"`, 'color:#e91e63;font-weight:bold');
    }
    console.log(`[DEV] ${inputs.length} candidate input(s) detected`);
  }

  inputs.forEach((input) => {
    if ((input as HTMLInputElement).readOnly || input.disabled) return;
    // Fields already carrying a value are only skipped when this is not a
    // from-scratch fill (see overwriteExisting above).
    if (!overwriteExisting && input.value.trim()) return;
    // Skip React Select / custom-select typing inputs — these are handled by fillOpenEndedWithAI
    // via the known-field path. Filling them here with applyValueToField produces wrong text.
    if (input instanceof HTMLInputElement && isCustomSelectInput(input)) return;
    // Work-experience / education / date-section fields belong to the Workday
    // pass, which ran earlier in runFill. Left unguarded this pass overwrites
    // them, because the hint is built partly from the element id: a per-job
    // "...--location" matches the broad /location|address/ mapping and would get
    // the applicant's HOME address, and "...--startDate-dateSectionMonth-input"
    // matches /start.?date/ and would get a notice period like "2 weeks" written
    // into a numeric month box. Only reachable since a full fill started
    // overwriting already-filled inputs.
    if (onWorkday && isWorkdayOwnedField(input)) {
      logger.debug(`Skipping Workday-owned field — id: "${input.id}"`);
      return;
    }
    const hint = getFieldHint(input);

    // Skip reCAPTCHA and other system fields
    if (/recaptcha|g-recaptcha|captcha/.test(hint)) {
      logger.debug(`Skipping system field — hint: "${hint.slice(0, 60)}"`);
      return;
    }

    // On Workday, the generic text pass skips country/state — but they ARE filled
    // now, by the dedicated Workday pass that runs earlier in runFill() (see
    // fillWorkdayCountryAndState). They are excluded here because they are not
    // text inputs at all on Workday: they render as <button aria-haspopup="listbox">
    // whose cascading behaviour needs Country written and settled before State.
    // Writing them as plain text would put a display label where Workday expects
    // an internal id and corrupt the form, which is what this guard originally
    // existed to prevent. Refill targets for them come from the Workday pass.
    if (onWorkday && /\bcountry\b|\bstate\b|\bprovince\b/.test(hint)) {
      logger.debug(`Skipping Workday cascading dropdown — hint: "${hint.slice(0, 60)}"`);
      return;
    }

    // Dev mode: restrict to a single field type for targeted testing
    if (inDevMode && devConfig?.testOnlyField && !hint.includes(devConfig.testOnlyField.toLowerCase())) {
      return;
    }

    const fieldLog = matchPatternField(input, mappings);
    if (fieldLog.filled) {
      filledCount++;
      fieldLog.refillId = registerNonAiRefillTarget({ kind: 'pattern-text', el: input });
    }
    fieldLogs.push(fieldLog);

    if (inDevMode && devConfig?.showDetectionSignals) {
      if (fieldLog.filled) {
        console.log(`%c  ✓ ${fieldLog.fieldLabel || hint.slice(0, 50)}`, 'color:#4caf50', `→ "${fieldLog.value}"`);
      } else {
        console.log(`%c  ✗ ${fieldLog.fieldLabel || hint.slice(0, 50)}`, 'color:#f44336', `— ${fieldLog.reason}`);
      }
    }
  });

  const totalFields = fieldLogs.length;
  logger.info(`Filled ${filledCount}/${totalFields} fields`);

  if (inDevMode) {
    console.log('%c[DEV] ══════════════════════════════', 'color:#2196f3');
    console.log(`%c[DEV] Filled ${filledCount}/${totalFields} fields`, 'color:#2196f3;font-weight:bold');
    console.log('%c[DEV] ══════════════════════════════', 'color:#2196f3');
    if (devConfig?.saveTestResults) {
      chrome.storage.local.set({ lastDevTestResult: {
        timestamp: new Date().toISOString(),
        testOnlyField: devConfig.testOnlyField,
        filledCount, totalFields,
        fields: fieldLogs.map(f => ({ label: f.fieldLabel, filled: f.filled, value: f.value, reason: f.reason })),
      }});
      console.log('[DEV] Results saved → chrome.storage lastDevTestResult');
    }
  }

  showFillNotification(filledCount, totalFields);

  // Try to get job context for log enrichment
  const jobData = extractJobData();

  return {
    fields: fieldLogs,
    jobTitle: jobData?.title || '',
    company: jobData?.company || '',
    boardType: detectBoardType(window.location.href),
  };
}

function getRadioGroupHint(radio: HTMLInputElement): string {
  // Prefer fieldset > legend
  const fieldset = radio.closest('fieldset');
  if (fieldset) {
    const legend = fieldset.querySelector('legend');
    if (legend?.textContent?.trim()) return legend.textContent.toLowerCase();
  }
  // Walk up looking for a standalone heading or role="group" label
  let ancestor = radio.parentElement;
  for (let i = 0; i < 6 && ancestor; i++) {
    const heading = ancestor.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > legend,[role="group"] > span,[aria-label]');
    if (heading?.textContent?.trim()) return heading.textContent.toLowerCase();
    const ariaLabel = ancestor.getAttribute('aria-label') || ancestor.getAttribute('aria-labelledby');
    if (ariaLabel) return ariaLabel.toLowerCase();
    ancestor = ancestor.parentElement;
  }
  return radio.name.toLowerCase();
}

// `onlyGroupName`: scopes this to a single Refill of one radio group (see
// refillField) — same selection logic, just restricted to one group's radios.
async function fillRadioGroups(
  resumeData: any,
  resumeContent: string,
  jobDescription: string,
  companyName: string,
  smsConsentPref: 'yes' | 'no',
  onlyGroupName?: string
): Promise<FieldLogEntry[]> {
  const radioInputs = document.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  const groups = new Map<string, HTMLInputElement[]>();
  const logs: FieldLogEntry[] = [];

  radioInputs.forEach(radio => {
    const name = radio.name || '';
    if (!name) return;
    if (onlyGroupName && name !== onlyGroupName) return;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(radio);
  });

  const radioOptionText = (r: HTMLInputElement): string => {
    const labelEl = r.id ? document.querySelector(`label[for="${r.id}"]`) : null;
    return (labelEl?.textContent || r.value || r.parentElement?.textContent || '').toLowerCase();
  };

  for (const [groupName, radios] of groups) {
    const hint = getRadioGroupHint(radios[0]);
    const label = getFieldLabel(radios[0]) || hint.slice(0, 80);
    const isSmsConsent = isSmsConsentField(hint);

    // Ordered candidate keywords to try against this group's options — may be a
    // single yes/no value, or a multi-value set for enum-style fields like gender/
    // race/veteran (['asian'], ['male', 'man'], etc.).
    let candidateKeywords: string[] | null = null;
    let matchedReason: string | null = null;
    let isAiAnswer = false;

    if (isSmsConsent) {
      candidateKeywords = consentKeywords(smsConsentPref === 'yes');
      matchedReason = 'SMS Consent Preference';
    } else {
      // Use the shared known-field registry so radio groups stay in sync with
      // select elements and the user's resume data (no more hardcoded defaults).
      const known = getKnownFieldValue(hint, resumeData);
      if (known) {
        candidateKeywords = known.keywords;
        matchedReason = known.label;
      }
    }

    // AI fallback is scoped to genuine 2-option Yes/No radio groups ONLY. Enum
    // fields (gender, race, veteran — 3+ options with no known match) must never
    // take this path: a fuzzy "no" match can hit unrelated option text (e.g. "no"
    // inside "Hispanic or Lati-NO"), picking a wrong option instead of leaving
    // the field honestly unfilled.
    if (!candidateKeywords && !isSmsConsent && radios.length === 2) {
      const hasYes = radios.some(r => /^\s*yes\b/.test(radioOptionText(r)));
      const hasNo  = radios.some(r => /^\s*no\b/.test(radioOptionText(r)));
      if (hasYes && hasNo) {
        emitFillProgress({ type: 'ai_thinking', label: label.slice(0, 60) });
        const ai = await requestYesNoAnswer({ fieldLabel: label || hint, resumeContent, jobDescription, companyName });
        if (ai?.answer) {
          candidateKeywords = [ai.answer];
          matchedReason = 'Generated by Claude (yes_no)';
          isAiAnswer = true;
        }
      }
    }

    if (!candidateKeywords) {
      logs.push({
        fieldName: groupName,
        fieldType: 'radio',
        fieldLabel: label,
        fieldHint: hint.slice(0, 120),
        filled: false,
        value: null,
        reason: matchedReason ? `No radio option matched [${matchedReason}]` : 'No matching pattern for radio group',
      });
      continue;
    }

    // Try each candidate keyword against every radio's value/label text — same
    // fuzzy matching fillSelectElements already uses for <select> — first match wins.
    let target: HTMLInputElement | undefined;
    let matchedValue = '';
    for (const kw of candidateKeywords) {
      target = radios.find(r => matchesKeyword(r.value, kw) || matchesKeyword(radioOptionText(r), kw));
      if (target) { matchedValue = kw; break; }
    }

    if (target) {
      target.checked = true;
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('input',  { bubbles: true }));
      // Click the associated label too — Greenhouse hides radios visually and
      // drives state from label clicks, not the radio's checked property.
      const labelEl = target.id
        ? document.querySelector<HTMLElement>(`label[for="${target.id}"]`)
        : target.closest('label');
      if (labelEl) labelEl.click();
      else target.dispatchEvent(new Event('click', { bubbles: true }));
      logger.debug(`✓ Radio "${groupName}" → "${matchedValue}" (hint: "${hint.slice(0, 60)}")`);
      const fieldLog: FieldLogEntry = {
        fieldName: groupName,
        fieldType: 'radio',
        fieldLabel: label,
        fieldHint: hint.slice(0, 120),
        filled: true,
        value: matchedValue,
        reason: matchedReason,
        generatedByAI: isAiAnswer,
      };
      if (!onlyGroupName) fieldLog.refillId = registerNonAiRefillTarget({ kind: 'radio-group', name: groupName });
      logs.push(fieldLog);
      // Attach the "learn from a manual override" listener AFTER our own synthetic
      // events above have already fired, so it only fires on real user interaction.
      if (isSmsConsent) watchSmsConsentRadios(radios);
    } else {
      logger.debug(`✗ Radio "${groupName}" — no option matched [${candidateKeywords.join(', ')}]`);
      logs.push({
        fieldName: groupName,
        fieldType: 'radio',
        fieldLabel: label,
        fieldHint: hint.slice(0, 120),
        filled: false,
        value: null,
        reason: `No radio option matched [${candidateKeywords.join(', ')}]`,
      });
      if (isSmsConsent) watchSmsConsentRadios(radios);
    }
  }

  return logs;
}

// Handles Greenhouse-style Yes/No segmented button controls that are real
// <button> elements (not radio inputs). Walks up from the button group to
// find the question label, then uses the same getKnownFieldValue logic.
function getButtonGroupContextHint(container: HTMLElement): string {
  let el: HTMLElement | null = container;
  for (let i = 0; i < 8 && el; i++) {
    let prev = el.previousElementSibling as HTMLElement | null;
    while (prev) {
      const text = prev.textContent?.trim();
      if (text && text.length > 4) return text.toLowerCase();
      prev = prev.previousElementSibling as HTMLElement | null;
    }
    el = el.parentElement;
  }
  return '';
}

// `onlyContainer`: scopes this to a single Refill of one button group (see
// refillField) — same yes/no detection and click logic, just restricted to the
// buttons inside one container instead of the whole page.
async function fillButtonGroups(
  resumeData: any,
  resumeContent: string,
  jobDescription: string,
  companyName: string,
  smsConsentPref: 'yes' | 'no',
  onlyContainer?: HTMLElement
): Promise<FieldLogEntry[]> {
  const logs: FieldLogEntry[] = [];
  const visited = new Set<Element>();

  const allButtons = onlyContainer
    ? Array.from(onlyContainer.querySelectorAll<HTMLElement>('button, [role="button"]'))
    : Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));

  for (const btn of allButtons) {
    if (visited.has(btn)) continue;
    const parent = btn.parentElement;
    if (!parent) continue;

    // Collect sibling interactive elements in this container
    const sibs = Array.from(parent.children).filter(c =>
      c.tagName === 'BUTTON' || c.getAttribute('role') === 'button'
    ) as HTMLElement[];

    if (sibs.length < 2 || sibs.length > 6) continue;

    const texts = sibs.map(b => b.textContent?.trim().toLowerCase() || '');
    const yesIdx = texts.findIndex(t => t === 'yes');
    const noIdx  = texts.findIndex(t => t === 'no');
    if (yesIdx === -1 || noIdx === -1) continue;

    sibs.forEach(b => visited.add(b));

    const hint = getButtonGroupContextHint(parent);
    if (!hint) continue;

    const isSmsConsent = isSmsConsentField(hint);
    let target: 'yes' | 'no' | null = null;
    let matchedReason: string | null = null;

    if (isSmsConsent) {
      target = smsConsentPref;
      matchedReason = 'SMS Consent Preference';
    } else {
      const known = getKnownFieldValue(hint, resumeData);
      target = (known?.keywords.find(k => k === 'yes' || k === 'no') as 'yes' | 'no' | undefined) ?? null;
    }

    // No known pattern — ask Claude to decide, same as open-ended text fields.
    if (!target && !isSmsConsent) {
      emitFillProgress({ type: 'ai_thinking', label: hint.slice(0, 60) });
      const ai = await requestYesNoAnswer({ fieldLabel: hint, resumeContent, jobDescription, companyName });
      if (ai?.answer) {
        target = ai.answer;
        matchedReason = 'Generated by Claude (yes_no)';
      }
    }

    if (!target) {
      logs.push({ fieldName: hint.slice(0, 50), fieldType: 'button-group', fieldLabel: hint.slice(0, 80), fieldHint: hint.slice(0, 120), filled: false, value: null, reason: 'No matching pattern' });
      continue;
    }

    const btnToClick = sibs[target === 'yes' ? yesIdx : noIdx] as HTMLButtonElement | null;
    if (btnToClick && !(btnToClick as HTMLButtonElement).disabled) {
      btnToClick.click();
      logger.debug(`✓ Button group "${hint.slice(0, 60)}" → "${target}"`);
      const buttonGroupRefillId = onlyContainer ? undefined : registerNonAiRefillTarget({ kind: 'button-group', container: parent });
      logs.push({
        fieldName: hint.slice(0, 50),
        fieldType: 'button-group',
        fieldLabel: hint.slice(0, 80),
        fieldHint: hint.slice(0, 120),
        filled: true,
        value: target,
        reason: matchedReason,
        refillId: buttonGroupRefillId,
        generatedByAI: matchedReason === 'Generated by Claude (yes_no)',
      });
      // Attach the "learn from a manual override" listener AFTER the click above,
      // so it only fires on real user interaction, not our own synthetic click.
      if (isSmsConsent) watchSmsConsentButtons(sibs, yesIdx, noIdx);
    }
  }

  return logs;
}

// Handles location text inputs that trigger a typeahead/autocomplete dropdown after
// the sync fill sets the city value. Waits for the dropdown, then clicks the best
// city+state match so the field registers a proper selection (not just raw text).
async function fillLocationAutocompletes(resumeData: any): Promise<FieldLogEntry[]> {
  const logs: FieldLogEntry[] = [];
  const p = resumeData?.personal;
  if (!p) return logs;

  const loc = typeof p.location === 'object' ? p.location : { city: '', state: '', country: '' };
  const city  = (loc.city  || '').trim();
  const state = (loc.state || '').trim();
  if (!city) return logs;

  const cityLower  = city.toLowerCase();
  const stateLower = state.toLowerCase();

  // Find text inputs that were filled with the city value by the sync pass
  // and look like a location/city autocomplete field
  const candidates = Array.from(document.querySelectorAll<HTMLInputElement>(
    'input[type="text"], input:not([type])'
  )).filter(el => {
    if (el.disabled || el.readOnly || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.value.trim().toLowerCase() !== cityLower) return false;
    const hint = getFieldHint(el).toLowerCase();
    return /\bcity\b|\blocation\b/.test(hint);
  });

  for (const el of candidates) {
    const hint  = getFieldHint(el);
    const label = getFieldLabel(el) || hint.slice(0, 40);

    // Re-trigger the autocomplete by re-focusing and firing input events
    el.focus();
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: cityLower.slice(-1), bubbles: true }));

    await new Promise(r => setTimeout(r, 750));

    // Collect visible dropdown options — support both [role="option"] and
    // common typeahead patterns (Twitter Typeahead, Downshift, plain <li>)
    let options: HTMLElement[] = Array.from(document.querySelectorAll<HTMLElement>(
      '[role="option"], [role="listbox"] li, .tt-suggestion, .pac-item, ' +
      '[class*="suggestion"]:not([aria-hidden="true"]), [class*="autocomplete-item"], [class*="dropdown-item"]'
    )).filter(o => {
      if (o.getAttribute('aria-hidden') === 'true') return false;
      const r = o.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });

    if (!options.length) {
      // Second attempt: mousedown to open
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
      await new Promise(r => setTimeout(r, 400));
      options = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="option"], [role="listbox"] li, .tt-suggestion, [class*="suggestion"]'
      )).filter(o => {
        const r = o.getBoundingClientRect(); return r.width > 0 && r.height > 0;
      });
    }

    if (!options.length) {
      logs.push({ fieldName: el.name, fieldType: 'autocomplete', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: false, value: null, reason: 'No dropdown options appeared' });
      continue;
    }

    // Pick best match: prefer option whose text begins with "City," and also
    // contains the state name — avoids "Austintown" when user typed "Austin"
    const best =
      options.find(o => {
        const t = o.textContent?.toLowerCase() || '';
        return t.includes(cityLower) && stateLower && t.includes(stateLower);
      }) ||
      options.find(o => {
        const t = o.textContent?.toLowerCase() || '';
        return t.startsWith(cityLower + ',') || t.startsWith(cityLower + ' ');
      }) ||
      options.find(o => (o.textContent?.toLowerCase() || '').includes(cityLower));

    if (best) {
      best.click();
      logger.debug(`✓ Location autocomplete: clicked "${best.textContent?.trim()}"`);
      logs.push({ fieldName: el.name, fieldType: 'autocomplete', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: true, value: best.textContent?.trim() || city, reason: null });
    } else {
      logs.push({ fieldName: el.name, fieldType: 'autocomplete', fieldLabel: label, fieldHint: hint.slice(0, 120), filled: false, value: null, reason: 'No matching option in dropdown' });
    }
  }

  return logs;
}

function showFillNotification(filled: number, total: number, customMsg?: string) {
  document.getElementById('job-assistant-notif')?.remove();

  const notif = document.createElement('div');
  notif.id = 'job-assistant-notif';
  const success = filled > 0;
  const pct = total > 0 ? Math.round((filled / total) * 100) : 0;

  notif.style.cssText = [
    'position:fixed', 'top:20px', 'right:20px', 'z-index:2147483647',
    `background:${success ? '#1b3a1b' : '#3a1b1b'}`, 'color:#fff',
    'padding:12px 18px', 'border-radius:8px', 'font-size:14px',
    `border:1px solid ${success ? '#4caf50' : '#ff6b6b'}`,
    'box-shadow:0 4px 16px rgba(0,0,0,.4)', 'font-family:sans-serif',
    'max-width:320px', 'line-height:1.4'
  ].join(';');

  notif.textContent = customMsg
    || (success
      ? `✓ Filled ${filled}/${total} fields (${pct}%)`
      : `⚠ No fields could be auto-filled on this page`);

  document.body.appendChild(notif);
  setTimeout(() => notif.remove(), 5000);
}

// Ask background to resolve a job-specific Yes/No question that has no known-field
// pattern (e.g. "comfortable working 3 days/week in office?") — used as a fallback
// for radio and button groups, mirroring the AI fallback already used for text fields.
function requestYesNoAnswer(params: {
  fieldLabel: string;
  resumeContent: string;
  jobDescription: string;
  companyName: string;
}): Promise<{ answer: 'yes' | 'no' | null; confidence: number } | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: 'generateYesNo', ...params }, (response) => {
      if (chrome.runtime.lastError) {
        logger.warn('generateYesNo error:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response || null);
      }
    });
  });
}

// Decides the answer for one Workday button-select question (see
// fillWorkdayQuestionSelects). Same order of trust as the radio/button-group
// passes: the stored SMS preference, then known resume/compliance fields, then
// Claude — but Claude only for a genuine Yes/No dropdown, never to guess among
// enum options like ethnicity or veteran category.
async function resolveWorkdayQuestion(
  question: string,
  options: string[],
  resumeData: any,
  resumeContent: string,
  jobDescription: string,
  companyName: string,
  smsConsentPref: 'yes' | 'no',
): Promise<{ keywords: string[]; reason: string } | null> {
  if (isSmsConsentField(question)) {
    return { keywords: consentKeywords(smsConsentPref === 'yes'), reason: 'Saved SMS preference' };
  }

  const known = getKnownFieldValue(question.toLowerCase(), resumeData);
  if (known) return { keywords: known.keywords, reason: `Known field: ${known.label}` };

  const isYesNo = options.length === 2
    && options.some(o => /^\s*yes\b/i.test(o))
    && options.some(o => /^\s*no\b/i.test(o));
  if (!isYesNo) return null;

  emitFillProgress({ type: 'ai_thinking', label: question.slice(0, 60) });
  const ai = await requestYesNoAnswer({ fieldLabel: question, resumeContent, jobDescription, companyName });
  return ai?.answer ? { keywords: [ai.answer], reason: 'Generated by Claude (yes_no)' } : null;
}

// Option wording for a consent question, in match-priority order. Sites phrase
// these as Yes/No, "I agree", or (Workday) "Opt-In" / "Opt-Out", so a bare
// 'yes'/'no' keyword misses half of them. 'i agree' rather than 'agree' so a
// "contains" match cannot land on "I do not agree".
function consentKeywords(optIn: boolean): string[] {
  return optIn
    ? ['opt-in', 'opt in', 'yes', 'i agree', 'i consent', 'i accept']
    : ['opt-out', 'opt out', 'no', 'i do not', 'i disagree', 'i decline'];
}

// ── SMS / text-message consent preference ──────────────────────────────────────
// Not a resume field — a standalone learned preference. Defaults to "yes" (opt in) until the
// user answers one of these on a live form, at which point their choice is saved
// and reused everywhere else. See fillRadioGroups / fillButtonGroups.
const SMS_CONSENT_PATTERN =
  /text.?message|\bsms\b.{0,30}(consent|updat|opt)|communication.?consent|consent.*receiv.*text|receiv.*text.*message|agree.{0,60}\bsms\b|\bvia\s+sms\b/i;

function isSmsConsentField(hint: string): boolean {
  return SMS_CONSENT_PATTERN.test(hint);
}

function getSmsConsentPref(): Promise<'yes' | 'no'> {
  return new Promise((resolve) => {
    chrome.storage.local.get(['jae_sms_consent_pref'], (res) => {
      resolve(res.jae_sms_consent_pref === 'no' ? 'no' : 'yes');
    });
  });
}

function persistSmsConsentPref(value: 'yes' | 'no'): void {
  chrome.storage.local.set({ jae_sms_consent_pref: value });
  showFillNotification(1, 1, `Preference updated — text message consent set to "${value === 'yes' ? 'Yes' : 'No'}"`);
}

// Attach once per radio group; fires only on genuine user interaction since callers
// register this after their own synthetic fill has already dispatched its events.
function watchSmsConsentRadios(radios: HTMLInputElement[]): void {
  if (!radios.length || radios[0].dataset.jaeSmsWatched) return;
  radios.forEach(r => {
    r.dataset.jaeSmsWatched = '1';
    r.addEventListener('change', () => {
      if (!r.checked) return;
      const labelEl = r.id ? document.querySelector(`label[for="${r.id}"]`) : null;
      const text = (labelEl?.textContent || r.value || r.parentElement?.textContent || '').toLowerCase();
      persistSmsConsentPref(text.includes('yes') ? 'yes' : 'no');
    });
  });
}

function watchSmsConsentButtons(buttons: HTMLElement[], yesIdx: number, noIdx: number): void {
  const yesBtn = buttons[yesIdx];
  const noBtn = buttons[noIdx];
  if (!yesBtn || !noBtn || yesBtn.dataset.jaeSmsWatched) return;
  yesBtn.dataset.jaeSmsWatched = '1';
  yesBtn.addEventListener('click', () => persistSmsConsentPref('yes'));
  noBtn.addEventListener('click', () => persistSmsConsentPref('no'));
}

// Ask background to generate an AI answer for an unfilled open-ended field
function requestAIAnswer(params: {
  fieldLabel: string;
  fieldHint: string;
  resumeContent: string;
  jobDescription: string;
  companyName: string;
}): Promise<{ answer: string; questionType: string; confidence: number } | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action: 'generateAnswer', ...params }, (response) => {
      if (chrome.runtime.lastError) {
        logger.warn('generateAnswer error:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response || null);
      }
    });
  });
}

// Second pass: fill any empty textarea/text/combobox fields that look like open-ended questions
async function fillOpenEndedWithAI(
  result: FillResult,
  resumeData: any,
  resumeContent: string,
  jobDescription: string
): Promise<void> {
  // Exclude aria-hidden inputs — these are hidden native backing inputs used by custom
  // select libraries for form submission only. Do NOT also exclude tabindex="-1" because
  // React Select's typing input may legitimately have tabindex="-1" in some configurations.
  const candidates = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'textarea, input[type="text"]:not([aria-hidden="true"]), input:not([type]):not([aria-hidden="true"])'
  );

  for (const el of Array.from(candidates)) {
    if (el.value.trim() || (el as HTMLInputElement).readOnly || el.disabled) continue;
    if (/recaptcha|g-recaptcha|captcha/.test(el.name + el.id)) continue;
    // Workday button-selects are answered through the button by the Workday
    // pass; their inner typing input would otherwise be retried here as a
    // generic custom select and could clobber that answer.
    if (isInsideWorkdayButtonSelect(el)) continue;

    const isInputEl = el instanceof HTMLInputElement;
    // Detect if this input lives inside a custom select/dropdown component
    const selectContainer = isInputEl ? findCustomSelectContainer(el as HTMLInputElement) : null;
    const isDropdown = selectContainer !== null;

    const fieldType = el instanceof HTMLTextAreaElement ? 'textarea' : 'text';
    // Use the rich hint (which includes ancestor label text) for detection
    const richHint = getFieldHint(el);
    const label = getFieldLabel(el) || el.placeholder || richHint.split(' ').slice(0, 8).join(' ');
    const hint = el.placeholder || '';

    // Custom selects: try AI for any labelled question field.
    // Plain text fields: only try if they look like an open question.
    if (!isDropdown && !isLikelyOpenQuestion(richHint, '', fieldType)) continue;

    const detected = detectQuestionType(richHint, '');
    if (!isDropdown && !detected.shouldTryAI) continue;

    // For custom dropdowns: check known fields first (work auth, sponsorship, gender,
    // Hispanic, race, veteran, disability) — no AI call needed for these.
    if (isDropdown && selectContainer) {
      const known = getKnownFieldValue(richHint, resumeData);
      if (known) {
        logger.debug(`Known-field fill (custom-select) "${known.label}": keywords="${known.keywords.join(', ')}"`);
        let filled = await activateCustomSelect(el as HTMLInputElement, selectContainer, known.keywords);
        if (!filled && known.categoryKeywords && isWorkdayPage()) {
          // Flat match failed — Workday nests this option inside a category
          // submenu (e.g. LinkedIn under "Social Media/Job Board").
          filled = await activateNestedWorkdaySelect(el as HTMLInputElement, selectContainer, known.keywords, known.categoryKeywords);
        }
        const fieldName = el.name || el.id || '';
        // These are resolved inside the AI pass, which runs AFTER runFill's
        // emit loop, so nothing here reached the sidebar — a known-field
        // dropdown was filled (or missed) invisibly. Emit both outcomes so it
        // appears like any other field, with a Refill target when we have one.
        const knownRefillId = (isWorkdayPromptInput(el) && selectContainer)
          ? registerNonAiRefillTarget({
              kind: 'workday-prompt', el: el as HTMLInputElement, container: selectContainer,
              keywords: known.keywords, categoryKeywords: known.categoryKeywords,
            })
          : undefined;
        if (filled) {
          result.fields.push({ fieldName, fieldType: 'select', fieldLabel: label, fieldHint: hint, filled: true, value: known.keywords[0], reason: `Known field: ${known.label}`, refillId: knownRefillId });
          emitFillProgress({ type: 'field', filled: true, id: knownRefillId, label, value: known.keywords[0] });
        } else {
          logger.debug(`✗ Known-field: no matching option for "${known.label}" keywords="${known.keywords.join(', ')}"`);
          const reason = `No option matched ${known.label} (${known.keywords.join(', ')})`;
          result.fields.push({ fieldName, fieldType: 'select', fieldLabel: label, fieldHint: hint, filled: false, value: null, reason, refillId: knownRefillId });
          emitFillProgress({ type: 'field', filled: false, id: knownRefillId, label, value: '', reason });
        }
        continue; // don't call AI for these fields
      }
    }

    logger.debug(`AI attempting${isDropdown ? ' (custom-select)' : ''}: "${richHint.slice(0, 60)}"`);
    emitFillProgress({ type: 'ai_thinking', label: label.slice(0, 60) });

    const aiResponse = await requestAIAnswer({
      fieldLabel: richHint.slice(0, 200),
      fieldHint: hint,
      resumeContent,
      jobDescription,
      companyName: result.company,
    });

    if (!aiResponse?.answer) {
      logger.debug(`✗ AI returned no answer (type: ${aiResponse?.questionType ?? 'null'})`);
      emitFillProgress({ type: 'field', filled: false, label: label.slice(0, 60), value: 'No answer generated' });
      continue;
    }

    let filled = false;

    if (isDropdown && selectContainer) {
      // Click through the dropdown to select the matching option ("Yes", "No", etc.)
      // rather than typing the full AI-generated paragraph into the search input.
      // For AI answers: extract first keyword (e.g. "Yes, I am authorized" → "yes")
      const aiKeyword = aiResponse.answer.trim().split(/[\s,!.;:]/)[0].toLowerCase();
      filled = await activateCustomSelect(el as HTMLInputElement, selectContainer, [aiKeyword]);
      if (!filled) {
        logger.debug(`✗ Custom-select: no matching option for "${label.slice(0, 60)}"`);
        continue;
      }
    } else {
      applyValueToField(el, aiResponse.answer);
      filled = true;
    }
    // (note: known-field pre-check is handled above before the AI call)

    logger.debug(`✓ AI filled "${label.slice(0, 60)}" (${aiResponse.questionType}, ${aiResponse.confidence}%)`);

    // Register plain text/textarea AI answers for the on-page fix icon + read-back
    // check. Custom-dropdown answers (isDropdown branch above) are click-driven,
    // not controlled-input writes, and are out of scope for read-back verification.
    let fieldId: number | undefined;
    if (!isDropdown) {
      fieldId = registerAiField(
        el as HTMLInputElement | HTMLTextAreaElement,
        { label, richHint, hint, resumeContent, jobDescription, companyName: result.company },
        aiResponse.answer,
        'filled'
      );
      // Reuse fieldId directly as the refill id — keeps it identical to the id
      // fieldFixOverlay already emits on field_update (regenerate via the on-page
      // icon), so the sidebar's one "id" per chip works for both entry points.
      refillRegistry.set(fieldId, { kind: 'ai-text', aiFieldId: fieldId });
    }

    emitFillProgress({ type: 'field', id: fieldId, filled: true, label: label.slice(0, 60), value: aiResponse.answer.slice(0, 60), ai: true });

    if (fieldId !== undefined) {
      const fid = fieldId;
      verifyFieldWrite(el as HTMLInputElement | HTMLTextAreaElement, aiResponse.answer).then(ok => {
        if (ok) return;
        updateFieldStatus(fid, 'unconfirmed');
        emitFillProgress({ type: 'field_update', id: fid, status: 'unconfirmed', reason: 'May not have saved — check this field' });
      });
    }

    // Update existing log entry if present, otherwise add one
    const fieldName = el.name || el.id || '';
    const existing = result.fields.find(
      f => (f.fieldName === fieldName && fieldName !== '') || f.fieldLabel === label
    );
    if (existing) {
      existing.filled = true;
      existing.value = aiResponse.answer;
      existing.reason = `Generated by Claude (${aiResponse.questionType})`;
      existing.generatedByAI = true;
      existing.confidence = aiResponse.confidence;
    } else {
      result.fields.push({
        fieldName,
        fieldType: isDropdown ? 'select' : fieldType,
        fieldLabel: label,
        fieldHint: hint,
        filled: true,
        value: aiResponse.answer,
        reason: `Generated by Claude (${aiResponse.questionType})`,
        generatedByAI: true,
        confidence: aiResponse.confidence,
      });
    }
  }
}

function requestCoverLetterGeneration(
  resumeContent: string,
  jobDescription: string,
  companyName: string,
  jobTitle: string
): Promise<string> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { action: 'generateCoverLetter', resumeContent, jobDescription, companyName, jobTitle },
      (response) => {
        if (chrome.runtime.lastError) resolve('');
        else resolve(response?.coverLetter || '');
      }
    );
  });
}

// Returns true if el is inside a "Cover Letter" section (not a Resume/CV section).
// Walks up until the first ancestor that holds a Cover Letter or Resume heading;
// that closest section decides. (The previous version bailed on ANY ancestor
// holding a Resume heading, so on a normal form where both sections share one
// <form>, the walk reached the form, saw "Resume/CV", and rejected every
// cover letter field.) When one ancestor holds both, the heading nearest
// before el in document order wins.
function isInCoverLetterSection(el: Element): boolean {
  const isCL  = (t: string) => /cover\s*letter/i.test(t);
  const isRes = (t: string) => /\bresume\b|\bcv\b|curriculum\s+vitae/i.test(t) && !/cover/i.test(t);
  let ancestor: Element | null = el.parentElement;
  for (let depth = 0; depth < 15 && ancestor && ancestor !== document.body; depth++) {
    const headings = Array.from(ancestor.querySelectorAll('h1,h2,h3,h4,h5,h6,label,legend,strong'));
    const hasCL  = headings.some(h => isCL(h.textContent || ''));
    const hasRes = headings.some(h => isRes(h.textContent || ''));
    if (hasCL && !hasRes) return true;
    if (hasRes && !hasCL) return false;
    if (hasCL && hasRes) {
      const before = headings.filter(h =>
        h.contains(el) || !!(h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      const nearest = before[before.length - 1];
      return !!nearest && isCL(nearest.textContent || '');
    }
    ancestor = ancestor.parentElement;
  }
  return false;
}

// Find the "Enter manually" button that belongs to the Cover Letter section.
// Text-match only ("enter manually") — this is also what keeps Dropbox/Google
// Drive categorically out of reach: those buttons never match this pattern, so
// there is no code path in this file that can click them.
function findCoverLetterEnterManuallyButton(): HTMLElement | null {
  const buttons = Array.from(document.querySelectorAll<HTMLElement>(
    'button, [role="button"], a'
  )).filter(el => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && /enter\s+manually/i.test(el.textContent || '');
  });
  return buttons.find(isInCoverLetterSection) || null;
}

// A visible, empty, not-yet-filled textarea that belongs to the Cover Letter
// section (e.g. Workable's always-visible "Cover letter (Optional)" box).
function findVisibleEmptyCoverLetterTextarea(): HTMLTextAreaElement | null {
  return Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea')).find(t => {
    if (t.value.trim() || t.disabled || t.readOnly) return false;
    const r = t.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return isInCoverLetterSection(t);
  }) || null;
}

// The file input belonging to the Cover Letter section (e.g. Ashby's upload-only
// "Upload File" control). Never involves clicking anything — same as
// injectResumePDF, the file is attached directly via the input's .files setter.
function findCoverLetterFileInput(): HTMLInputElement | null {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .find(isInCoverLetterSection) || null;
}

// Small poll helper — no generic wait/retry utility exists elsewhere in this
// codebase (checked); this replaces what would otherwise be a fixed sleep for
// case 2's post-click textarea reveal, which this codebase has a history of
// getting wrong with fixed timings.
async function waitForCondition<T>(
  check: () => T | null | undefined,
  { timeoutMs = 3000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<T | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = check();
    if (result) return result;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return check() ?? null;
}

// Attach a generated file the same way injectResumePDF attaches the stored
// resume: a File wrapped through DataTransfer, assigned to input.files, with
// change/input events fired so the page's own React/Vue state picks it up.
// The File only ever exists in memory: nothing is written to disk, so there is
// no temp file to clean up afterwards.
function attachGeneratedFile(input: HTMLInputElement, data: BlobPart, filename: string, mime: string): boolean {
  try {
    const file = new File([new Blob([data], { type: mime })], filename, { type: mime });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('input',  { bubbles: true }));
    return true;
  } catch {
    return false;
  }
}

// Every cover letter the auto-fill writes is mirrored into the sidebar
// Workspace (with Download), whether it was typed into a box, attached as a
// file, or could not be placed at all.
function showCoverLetterInSidebar(
  body: string, jobDescription: string, result: FillResult, placement: string, focus: boolean
): void {
  postToSidebar('showCoverLetter', {
    text: body,
    jobDescription,
    companyName: result.company,
    jobTitle: result.jobTitle,
    placement,
    focus,
  });
}

// Fills the cover letter following a strict priority ladder, taking the first
// shape that applies — detected by DOM shape / button text, never by hostname,
// so an unseen ATS with the same shape is still covered:
//   1. a visible textarea already on the page (Workable)
//   2. a manual-entry trigger that reveals one (Greenhouse "Enter manually")
//   3. upload-only — generate + attach a full-letter PDF, or .txt if the input
//      rejects PDF (Ashby). If neither is accepted, leave it unfilled and
//      surface it as needing attention.
// In every case the letter is shown in the sidebar Workspace with Download.
async function fillCoverLetterField(
  result: FillResult,
  resumeData: any,
  resumeContent: string,
  jobDescription: string
): Promise<void> {
  // Priority 1: already-visible textarea. In the common case fillOpenEndedWithAI
  // (which runs earlier in runFill) has already filled this via its generic
  // open-question pass, so this most often finds nothing. This is a safety net
  // for phrasing it doesn't recognize, using the dedicated cover-letter
  // generator instead of the generic Q&A one.
  let ta = findVisibleEmptyCoverLetterTextarea();

  if (!ta) {
    // Priority 2: a manual-entry trigger reveals one.
    const btn = findCoverLetterEnterManuallyButton();
    if (btn) {
      const beforeSet = new Set(Array.from(document.querySelectorAll('textarea')));
      btn.click();
      ta = await waitForCondition(() => {
        const areas = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea'));
        return (
          areas.find(t => !beforeSet.has(t) && !t.value.trim()) ||
          areas.find(t => {
            if (t.value.trim() || t.disabled || t.readOnly) return false;
            const r = t.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }) ||
          null
        );
      });
    }
  }

  if (ta) {
    emitFillProgress({ type: 'ai_thinking', label: 'Cover Letter' });
    const coverLetter = await requestCoverLetterGeneration(
      resumeContent, jobDescription, result.company, result.jobTitle
    );
    if (!coverLetter) {
      emitFillProgress({ type: 'field', filled: false, label: 'Cover Letter', value: 'Generation failed' });
      return;
    }

    applyValueToField(ta, coverLetter);
    emitFillProgress({ type: 'field', filled: true, label: 'Cover Letter', value: 'Typed in (see Workspace)', ai: true });
    showCoverLetterInSidebar(coverLetter, jobDescription, result, 'Typed into the page', false);

    result.fields.push({
      fieldName: 'cover_letter',
      fieldType: 'textarea',
      fieldLabel: 'Cover Letter',
      fieldHint: '',
      filled: true,
      value: coverLetter.slice(0, 80) + '...',
      reason: 'AI-generated cover letter',
      generatedByAI: true,
      confidence: 85,
    });
    return;
  }

  // Priority 3: upload-only. No cover letter field at all on this page if there's
  // no file input either — nothing to do.
  const fileInput = findCoverLetterFileInput();
  if (!fileInput) return;

  emitFillProgress({ type: 'ai_thinking', label: 'Cover Letter' });
  const coverLetter = await requestCoverLetterGeneration(
    resumeContent, jobDescription, result.company, result.jobTitle
  );
  if (!coverLetter) {
    emitFillProgress({ type: 'field', filled: false, label: 'Cover Letter', value: 'Generation failed' });
    return;
  }

  // A file reads as a standalone document, so it gets the full-letter wrapper
  // (header, salutation, sign-off) around the generated body.
  const header   = buildLetterHeader(resumeData);
  const fullText = buildFullLetterText(coverLetter, header, result.company);

  let format: 'pdf' | 'txt' | null = null;
  let attached = false;
  if (fileTypeAccepted(fileInput, 'pdf', 'application/pdf')) {
    format = 'pdf';
    attached = attachGeneratedFile(
      fileInput, buildLetterPdf(fullText, { boldFirstLine: !!header.name }) as BlobPart,
      coverLetterFilename(header, result.company, 'pdf'), 'application/pdf',
    );
  } else if (fileTypeAccepted(fileInput, 'txt', 'text/plain')) {
    format = 'txt';
    attached = attachGeneratedFile(
      fileInput, fullText, coverLetterFilename(header, result.company, 'txt'), 'text/plain',
    );
  }

  if (!format) {
    emitFillProgress({ type: 'field', filled: false, label: 'Cover Letter', value: 'Needs manual upload (PDF/.txt not accepted)' });
    result.fields.push({
      fieldName: 'cover_letter',
      fieldType: 'file',
      fieldLabel: 'Cover Letter',
      fieldHint: '',
      filled: false,
      value: null,
      reason: 'This site’s cover letter upload accepts neither PDF nor plain text. The generated letter is in the Workspace tab to download or copy.',
    });
    showCoverLetterInSidebar(coverLetter, jobDescription, result, 'Not attached: site rejects PDF and .txt', true);
    return;
  }

  emitFillProgress({
    type: 'field', filled: attached, label: 'Cover Letter',
    value: attached ? `Attached as .${format} (see Workspace)` : 'Attach failed',
  });
  showCoverLetterInSidebar(
    coverLetter, jobDescription, result,
    attached ? `Attached to the page as .${format}` : 'Attach failed: download it and upload it yourself',
    !attached,
  );
  result.fields.push({
    fieldName: 'cover_letter',
    fieldType: 'file',
    fieldLabel: 'Cover Letter',
    fieldHint: '',
    filled: attached,
    value: attached ? coverLetter.slice(0, 80) + '...' : null,
    reason: attached ? `AI-generated cover letter, attached as .${format}` : 'Failed to attach generated cover letter',
    generatedByAI: true,
    confidence: attached ? 80 : 0,
  });
}

// ── Resume PDF injection ──────────────────────────────────────────────────────
async function injectResumePDF(): Promise<boolean> {
  const stored = await new Promise<{ name: string; base64: string } | null>(resolve => {
    chrome.storage.local.get<{ jae_resume_pdf?: { name: string; base64: string } }>(
      ['jae_resume_pdf'], res => resolve(res.jae_resume_pdf || null),
    );
  });
  if (!stored?.base64) return false;

  const fileInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .filter(input => {
      const accept = (input.accept || '').toLowerCase();
      const label  = getFieldLabel(input).toLowerCase();
      const name   = (input.name  || '').toLowerCase();
      const id     = (input.id    || '').toLowerCase();
      const aria   = (input.getAttribute('aria-label') || '').toLowerCase();
      const isResume = ['resume', 'cv', 'curriculum vitae'].some(
        kw => label.includes(kw) || name.includes(kw) || id.includes(kw) || aria.includes(kw)
      );
      const acceptsPDF = !accept || accept.includes('pdf') || accept.includes('*') || accept.includes('application');
      return isResume || (acceptsPDF && !accept.includes('image'));
    });

  if (!fileInputs.length) return false;

  try {
    const binary = atob(stored.base64);
    const ab = new ArrayBuffer(binary.length);
    const ia = new Uint8Array(ab);
    for (let i = 0; i < binary.length; i++) ia[i] = binary.charCodeAt(i);
    const blob = new Blob([ab], { type: 'application/pdf' });
    const file = new File([blob], stored.name || 'resume.pdf', { type: 'application/pdf' });

    let injected = false;
    for (const input of fileInputs) {
      try {
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('input',  { bubbles: true }));
        injected = true;
      } catch { /* input may be read-only */ }
    }
    return injected;
  } catch {
    return false;
  }
}

// Listen for messages from popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {

  if (request.action === 'getJobData') {
    // Only respond from the main frame — iframes on the same tab also receive this
    // message (all_frames:true) and would race to respond first with null job data.
    if (window !== window.top) return;
    const jobData = extractJobData();
    sendResponse({ jobData });

  } else if (request.action === 'detectPageType') {
    if (window !== window.top) return;
    const pageType = detectPageType();
    const jobData = pageType === 'jobPosting' ? extractJobData() : null;
    sendResponse({ context: { type: pageType, jobData } });

  } else if (request.action === 'fillForm') {
    // Sent to every frame (see popup.ts). Frames not holding the form must not
    // hold the response channel open — returning true from all of them leaves the
    // popup's callback waiting on a frame that will never answer.
    if (!isFillableFrame()) return;
    logger.debug('Form filling triggered. Has description:', request.hasDescription || false);
    runFill(
      request.resumeData || request.resume,
      request.resume || '',
      request.jobData || null,
      !!(request as any).hasDescription,
      (result) => sendResponse({ success: true, ...result, devMode: isDev(), testOnlyField: getDevConfig().testOnlyField })
    );
    return true; // keep channel open for async response
  }
});

// Shared fill execution — called from the message handler above and from the sidebar trigger below
// Some ATS forms (Ashby in particular) run their own resume-parsing autofill when a
// resume file is dropped into the upload field — which can re-render and wipe out
// values we've already written to other fields. Give that a moment to settle before
// we write anything else on top of it.
const RESUME_AUTOFILL_SETTLE_MS = 1500;

// Scans for text/textarea fields still empty after the ENTIRE fill pipeline has
// run, and attaches a Collected Input capture listener to each — this is what
// catches a genuine needs_input field the user then fills in themselves. Must run
// at the end of runFill(), after every fill step (including the AI pass): a field
// still empty right after the sync pass isn't necessarily staying empty, since
// fillOpenEndedWithAI may fill it moments later — attaching here instead of at
// each pass's own site avoids mistaking our own later AI write for a user edit.
function registerManualCaptureCandidates(): void {
  const candidates = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'textarea, input[type="text"]:not([aria-hidden="true"]), input:not([type]):not([aria-hidden="true"])'
  );

  for (const el of Array.from(candidates)) {
    if (el.value.trim() || (el as HTMLInputElement).readOnly || el.disabled) continue;
    if (el.dataset.jaeManualCaptureWatched) continue;
    if (/recaptcha|g-recaptcha|captcha/.test(el.name + el.id)) continue;
    if (isInCoverLetterSection(el)) continue;

    const isInputEl = el instanceof HTMLInputElement;
    const selectContainer = isInputEl ? findCustomSelectContainer(el as HTMLInputElement) : null;
    if (selectContainer !== null) continue; // custom-select inputs resolve via click, not typed capture

    const fieldType = el instanceof HTMLTextAreaElement ? 'textarea' : 'text';
    const richHint = getFieldHint(el);

    // Same "is this actually a question" gate fillOpenEndedWithAI uses when
    // deciding whether to try AI on a field — reused here so we only attach
    // listeners to fields JAE actually identified as questions, not every blank
    // text input on the page (search boxes, promo codes, etc.).
    if (!isLikelyOpenQuestion(richHint, '', fieldType)) continue;
    if (!detectQuestionType(richHint, '').shouldTryAI) continue;

    const label = getFieldLabel(el) || el.placeholder || richHint.split(' ').slice(0, 8).join(' ');
    if (!label) continue;

    el.dataset.jaeManualCaptureWatched = '1';
    // isTrusted (a base Event property, not FocusEvent-specific) excludes a page
    // script synthesizing its own blur — same rationale as fieldFixOverlay.ts's
    // onFocusOut — from being misread as the user typing.
    el.addEventListener('blur', (e: Event) => {
      if (!e.isTrusted) return;
      const value = el.value.trim();
      if (value) void captureAnswer(label, value, 'manual');
    });
  }
}

async function runFill(
  resumeData: any,
  resumeText: string,
  jobData: { description?: string; title?: string; company?: string } | null,
  hasDescription: boolean,
  done?: (result: any) => void,
  attachPdf: boolean = true
): Promise<void> {
  // The fill trigger is broadcast to every frame in the tab; frames that are not
  // holding the application drop out here, before emitting any progress, so the
  // sidebar only ever hears from the frame that actually fills.
  if (!isFillableFrame()) {
    logger.debug(`Skipping fill in this frame (${countFillableFields()} fields) — ${window.location.href.slice(0, 80)}`);
    return;
  }
  logger.info(`Filling in frame: ${window === window.top ? 'top' : 'iframe'} — ${countFillableFields()} candidate field(s)`);

  // The fill rewrites large parts of the form and frameworks re-render blocks in
  // response. Left running, the watcher would read our own writes as the page
  // having changed and prompt to fill the step we just filled.
  pauseStepWatch();
  const step = describeCurrentStep();
  currentStep = step ?? currentStep;

  emitFillProgress({ type: 'start', ...(step ? stepPayload(step) : {}) });

  try {
    // Attach the stored resume PDF FIRST, and let any site-side resume-triggered
    // autofill finish, before we fill anything else — so our writes land last.
    // Skipped on Refill (attachPdf=false) — re-attaching on every refill can
    // re-trigger the page's own resume-upload autofill and wipe fields that
    // were just fixed. Use the standalone Reupload action for that instead.
    if (attachPdf) {
      const pdfFilled = await injectResumePDF();
      emitFillProgress({ type: 'pdf', filled: pdfFilled });
      if (pdfFilled) {
        await new Promise(resolve => setTimeout(resolve, RESUME_AUTOFILL_SETTLE_MS));
      }
    }

    const jobDescription: string = jobData?.description || '';
    const smsConsentPref = await getSmsConsentPref();

    // Workday first: its Country/State cascade and repeating work/education
    // blocks are shapes the generic pass cannot address at all (button-based
    // selects, split date sections, dynamic block ids). Running it before the
    // generic pass also means Country is settled before anything else touches
    // the address block — changing Country clears State.
    const workdayLogs: FieldLogEntry[] = [];
    if (isWorkdayPage()) {
      const resolveQuestion = (q: string, options: string[]) =>
        resolveWorkdayQuestion(q, options, resumeData, resumeText, jobDescription, jobData?.company || '', smsConsentPref);
      for (const w of await fillWorkdayApplication(resumeData, resolveQuestion)) {
        const entry: FieldLogEntry = {
          fieldName: w.fieldName, fieldType: w.fieldType, fieldLabel: w.fieldLabel,
          fieldHint: '', filled: w.filled, value: w.value, reason: w.reason,
        };
        // Only fields we know the intended value for can be refilled; a date
        // lives across several section inputs and has no single element, so it
        // gets no refill target rather than a broken one.
        if (w.el && w.desired) {
          entry.refillId = registerNonAiRefillTarget(
            w.fieldType === 'workday-select'
              ? { kind: 'workday-select', el: w.el, value: w.desired }
              : { kind: 'workday-text', el: w.el, value: w.desired },
          );
        }
        workdayLogs.push(entry);
      }
    }

    // A full "Fill this application" run overwrites; per-field Refill is how the
    // user re-does a single field without touching the rest.
    const result = fillApplicationForm(resumeData, true);
    result.fields.push(...workdayLogs);
    const selectLogs = fillSelectElements(resumeData);
    result.fields.push(...selectLogs);

    const radioLogs = await fillRadioGroups(resumeData, resumeText, jobDescription, result.company, smsConsentPref);
    result.fields.push(...radioLogs);
    const buttonGroupLogs = await fillButtonGroups(resumeData, resumeText, jobDescription, result.company, smsConsentPref);
    result.fields.push(...buttonGroupLogs);

    // Emit fields we could NOT fill as well as filled ones, so they reach the
    // sidebar and get a Refill button — previously they were dropped entirely.
    //
    // But only report a MEANINGFUL failure. fillApplicationForm logs an entry for
    // every candidate input on the page, most of which simply aren't ours to fill
    // ("No matching pattern"): emitting those floods Needs attention with every
    // untouched box, and worse, open-ended textareas would appear there AND again
    // as filled once the AI pass (which runs after this loop) answers them.
    for (const f of result.fields) {
      if (!f.filled && (!f.reason || f.reason === 'No matching pattern')) continue;
      emitFillProgress({
        type: 'field', filled: f.filled, id: f.refillId,
        label: f.fieldLabel || f.fieldName || 'Field',
        value: f.filled ? String(f.value || '').slice(0, 60) : '',
        reason: f.filled ? undefined : f.reason,
      });
    }

    await fillOpenEndedWithAI(result, resumeData, resumeText, jobDescription);

    const locLogs = await fillLocationAutocompletes(resumeData);
    for (const l of locLogs) {
      result.fields.push(l);
      if (l.filled) emitFillProgress({ type: 'field', filled: true, label: l.fieldLabel || 'Location', value: l.value || '' });
    }

    await fillCoverLetterField(result, resumeData, resumeText, jobDescription);

    registerManualCaptureCandidates();

    const filled = result.fields.filter(f => f.filled).length;
    const total  = result.fields.length;
    if (step) filledStepKeys.add(step.key);
    emitFillProgress({
      type: 'complete', filledCount: filled, totalCount: total,
      ...(step ? stepPayload(step) : {}),
    });

    chrome.storage.local.get(['formLogs'], res => {
      const logs: FormLogEntry[] = (res.formLogs as FormLogEntry[]) || [];
      logs.push({
        jobTitle:       result.jobTitle,
        company:        result.company,
        boardType:      result.boardType,
        timestamp:      new Date().toISOString(),
        url:            window.location.href,
        jobDescription: hasDescription,
        fields:         result.fields,
        summary: {
          totalFields: total,
          filled,
          failed:      total - filled,
          successRate: total > 0 ? Math.round((filled / total) * 100) : 0,
        },
      });
      if (logs.length > 50) logs.splice(0, logs.length - 50);
      chrome.storage.local.set({ formLogs: logs });
    });

    showFillNotification(filled, total);
    done?.(result);
  } catch (err) {
    logger.error('runFill error:', err);
    // The sidebar shows "Filling form…" from the 'start' event until a
    // 'complete' arrives. Without this, a throw anywhere in the pipeline leaves
    // it spinning forever with its buttons disabled, which reads to the user as
    // the extension having silently died.
    emitFillProgress({
      type: 'complete', filledCount: 0, totalCount: 0,
      error: err instanceof Error ? err.message : 'Fill failed',
      ...(step ? stepPayload(step) : {}),
    });
  } finally {
    // Re-baseline once the form has stopped reacting to the fill, so the next
    // genuine step change is measured against the page as it now stands.
    setTimeout(resumeStepWatch, 1200);
  }
}

// ── Sidebar-triggered actions ────────────────────────────────────────────────
// These three run in whichever frame is holding the form, which is not
// necessarily the frame the sidebar lives in: a careers site that embeds its ATS
// (MongoDB wraps the entire Greenhouse application in #grnhse_iframe) keeps the
// sidebar in the top document and the form one level down.
//
// The top frame runs them DIRECTLY — sidebarHost.ts is part of this same content
// script bundle, so a sidebar click can call straight into these. Only child
// frames need the background relay. That matters beyond tidiness: the relay hop
// goes through an MV3 service worker, and every failure along that path
// (a worker that never woke, an invalidated extension context) surfaces as
// chrome.runtime.lastError inside a callback that exists only to swallow it —
// the button does nothing, silently, with no way to tell filling-and-finding-
// nothing apart from never-ran.

function startSidebarFill(opts: { attachPdf?: boolean; jobData?: any }): void {
  chrome.storage.local.get(['resume'], (stored) => {
    const resumeData = (stored as any).resume;
    if (!resumeData?.personal) {
      emitFillProgress({ type: 'complete', filledCount: 0, totalCount: 0,
        error: 'No resume saved — add one in settings first' });
      return;
    }
    const jobData = opts.jobData || null;
    void runFill(resumeData, '', jobData, !!jobData?.description, undefined, opts.attachPdf !== false);
  });
}

function runReupload(): void {
  if (!isFillableFrame()) return;
  void injectResumePDF().then(pdfFilled => {
    emitFillProgress({ type: 'pdf', filled: pdfFilled });
  });
}

function runRefillField(id: unknown): void {
  // refillRegistry is per-frame, so only the frame that filled the field knows
  // the id; every other frame returns here.
  if (typeof id !== 'number' || !refillRegistry.has(id)) return;
  void refillField(id);
}

// Called by sidebarHost in the top frame, bypassing the relay entirely.
setLocalFillHandlers({ fill: startSidebarFill, reupload: runReupload, refillField: runRefillField });

chrome.runtime.onMessage.addListener((request) => {
  // excludeTop marks a broadcast the top frame has already handled in-process.
  // chrome.tabs.sendMessage fans out to every frame including the originator, so
  // without this the top frame would fill twice and the sidebar would receive
  // two competing 'complete' events.
  if (request.excludeTop && window === window.top) return;

  // "Fill this page" / "Fill this application" / "Refill". attachPdf is false for
  // Refill (see runFill). Frames not holding the form bail inside runFill.
  if (request.action === 'jae_fill_broadcast') {
    startSidebarFill({ attachPdf: request.attachPdf !== false, jobData: request.jobData });
    return;
  }

  // "Reupload" — re-attaches the stored resume PDF only, without touching any
  // other field. Only meaningful in the frame that owns the file input.
  if (request.action === 'jae_reupload_broadcast') {
    runReupload();
    return;
  }

  // A single field's Refill button on its chip in the Fill Progress tab. Re-runs
  // ONLY that field's own fill logic — no PDF re-attach, no other field, no cover
  // letter regeneration — and reports back through the existing field_update
  // progress event, which already knows how to patch one chip's value/status.
  if (request.action === 'jae_refill_broadcast') {
    runRefillField(request.id);
    return;
  }
});

async function refillField(id: number): Promise<void> {
  const target = refillRegistry.get(id);
  if (!target) {
    emitFillProgress({ type: 'field_update', id, status: 'unconfirmed', reason: 'Refill target no longer available on this page' });
    return;
  }

  if (target.kind === 'ai-text') {
    const ok = await triggerRegenerate(target.aiFieldId);
    // On success, fieldFixOverlay's own onRewritten callback (wired at the bottom
    // of this file) already emits the field_update progress event — nothing
    // further to do here. Only report the "field is gone" failure ourselves.
    if (!ok) {
      emitFillProgress({ type: 'field_update', id, status: 'unconfirmed', reason: 'Could not regenerate — field no longer on page' });
    }
    return;
  }

  if (
    (target.kind === 'select' && !document.contains(target.el)) ||
    (target.kind === 'pattern-text' && !document.contains(target.el)) ||
    (target.kind === 'button-group' && !document.contains(target.container)) ||
    ((target.kind === 'workday-select' || target.kind === 'workday-text' || target.kind === 'workday-prompt') && !document.contains(target.el))
  ) {
    emitFillProgress({ type: 'field_update', id, status: 'unconfirmed', reason: 'Field no longer on page' });
    return;
  }

  const resumeData = await getStoredResumeData();
  if (!resumeData?.personal) {
    emitFillProgress({ type: 'field_update', id, status: 'unconfirmed', reason: 'No resume data — save your resume in settings first' });
    return;
  }

  // Mirrors the existing whole-page Refill button's context (see jae_fill_triggered
  // above): no jobDescription/resumeText snapshot is threaded through today, and
  // company comes fresh from the page itself via extractJobData().
  const jobDescription = '';
  const resumeText = '';
  const company = extractJobData()?.company || '';
  const smsConsentPref = await getSmsConsentPref();

  let fieldLog: FieldLogEntry | null = null;

  switch (target.kind) {
    case 'pattern-text':
      fieldLog = await refillPatternTextField(target.el);
      break;
    case 'select':
      fieldLog = fillSelectElements(resumeData, target.el)[0] || null;
      break;
    case 'radio-group':
      fieldLog = (await fillRadioGroups(resumeData, resumeText, jobDescription, company, smsConsentPref, target.name))[0] || null;
      break;
    case 'button-group':
      fieldLog = (await fillButtonGroups(resumeData, resumeText, jobDescription, company, smsConsentPref, target.container))[0] || null;
      break;
    case 'workday-prompt': {
      // Mirror the original fill: flat match first, then the category drill-down.
      let ok = await activateCustomSelect(target.el, target.container, target.keywords);
      if (!ok && target.categoryKeywords) {
        ok = await activateNestedWorkdaySelect(target.el, target.container, target.keywords, target.categoryKeywords);
      }
      fieldLog = {
        fieldName: target.el.id || '', fieldType: 'select',
        fieldLabel: target.el.id || 'Workday field', fieldHint: '',
        filled: ok, value: ok ? target.keywords[0] : null,
        reason: ok ? null : 'No matching option — choose it yourself',
      };
      break;
    }
    case 'workday-select':
    case 'workday-text': {
      const ok = await rewriteWorkdayField(target.el, target.value, target.kind);
      fieldLog = {
        fieldName: target.el.id || '', fieldType: target.kind,
        fieldLabel: target.el.id || 'Workday field', fieldHint: '',
        filled: ok, value: ok ? target.value : null,
        reason: ok ? null : 'Workday did not accept the value — enter it yourself',
      };
      break;
    }
  }

  if (fieldLog?.filled) {
    emitFillProgress({ type: 'field_update', id, value: String(fieldLog.value || '').slice(0, 60), reason: 'Refilled' });
  } else {
    emitFillProgress({ type: 'field_update', id, status: 'unconfirmed', reason: fieldLog?.reason || 'Refill found no match' });
  }
}

//logger.info('Content script loaded on', window.location.href);

// Initialise the selection toolbar, field-fix overlay, and sidebar host.
// All must come after all functions are defined.
initSelectionToolbar(applyValueToField);
initFieldFixOverlay(applyValueToField, requestAIAnswer, (id, value, status, source, meta) => {
  emitFillProgress({
    type: 'field_update',
    id,
    status,
    value: value.slice(0, 60),
    reason: status === 'unconfirmed'
      ? 'May not have saved — check this field'
      : (source === 'regenerate' ? 'Regenerated' : 'Edited manually'),
  });
  // Any user-driven change to an AI-written answer — typed over it directly, or via
  // the popup's Regenerate/Write custom — is Collected Input source 'ai-edit'.
  void captureAnswer(meta.label, value, 'ai-edit');
});
initSidebarHost(extractJobData);

// Watch for the application advancing to a new step. Runs in every frame — the
// form is often not in the top one — but only the frame holding it announces
// anything (see initStepWatcher).
initStepWatcher();
