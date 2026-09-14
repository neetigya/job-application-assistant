// "Collected Input" — captures answers the user actually typed or edited on real
// application forms into jae_collected_pending, a review queue separate from the
// hand-curated jae_qa_bank. Two capture sources, both wired in from content.ts /
// fieldFixOverlay.ts rather than inventing new detection mechanisms:
//   'manual'  — a field left needs_input that the user then filled in themselves
//   'ai-edit' — an AI-generated answer the user edited (in-place or via the
//               on-page fix-icon popup) before the form was submitted

import { normalizeQuestion } from '../utils/questionAnswerer';
import { CollectedAnswer, CollectedPendingAnswer } from '../types/resume';
import { logger } from '../utils/logger';

const ACTIVE_KEY  = 'jae_collected_active';
const PENDING_KEY = 'jae_collected_pending';
const PENDING_CAP = 25;

function getPreferences(): Promise<{ collectAnswers?: boolean }> {
  return new Promise(resolve => {
    chrome.storage.local.get(['preferences'], res => resolve((res as any).preferences || {}));
  });
}

function getPending(): Promise<CollectedPendingAnswer[]> {
  return new Promise(resolve => {
    chrome.storage.local.get([PENDING_KEY], res => resolve((res as any)[PENDING_KEY] || []));
  });
}

function getActive(): Promise<CollectedAnswer[]> {
  return new Promise(resolve => {
    chrome.storage.local.get([ACTIVE_KEY], res => resolve((res as any)[ACTIVE_KEY] || []));
  });
}

// Capture one answer into the Pending review queue. Safe to call repeatedly for
// the same field (e.g. every blur) — a matching pending entry is overwritten in
// place ("latest wins") rather than duplicated.
export async function captureAnswer(
  question: string,
  answer: string,
  source: 'manual' | 'ai-edit'
): Promise<void> {
  const q = question.trim();
  const a = answer.trim();
  if (!q || !a) return;

  const prefs = await getPreferences();
  if (prefs.collectAnswers === false) return;

  const normalized = normalizeQuestion(q);
  const [pending, active] = await Promise.all([getPending(), getActive()]);
  const matchesActive = active.some(entry => normalizeQuestion(entry.question) === normalized);

  const now = Date.now();
  const existingIdx = pending.findIndex(entry => normalizeQuestion(entry.question) === normalized);

  if (existingIdx >= 0) {
    const existing = pending[existingIdx];
    pending[existingIdx] = {
      ...existing,
      question: q,
      answer: a,
      source,
      updatedAt: now,
      capturedAt: now,
      matchesActive,
    };
    logger.debug(`[collectedInput] updated pending entry for "${q.slice(0, 50)}"`);
  } else {
    pending.push({
      id: crypto.randomUUID(),
      question: q,
      answer: a,
      source,
      createdAt: now,
      updatedAt: now,
      capturedAt: now,
      matchesActive,
    });
    logger.debug(`[collectedInput] captured new pending entry (${source}) for "${q.slice(0, 50)}"`);
  }

  // FIFO cap — drop the oldest by capturedAt, same pattern as jae_jd_history at its cap.
  pending.sort((a, b) => a.capturedAt - b.capturedAt);
  while (pending.length > PENDING_CAP) pending.shift();

  chrome.storage.local.set({ [PENDING_KEY]: pending });
}
