// Shared Claude model catalog + user-configurable model settings.
// Two independently-selectable task categories, mirroring how background.ts
// actually calls the API:
//   - "fast"   parsing, classification, yes/no questions, resume/Q&A extraction
//   - "answer" open-ended question answers and cover letters (quality-sensitive prose)

export interface ModelOption {
  id: string;
  label: string;
}

export const AVAILABLE_MODELS: ModelOption[] = [
  { id: 'claude-opus-5',             label: 'Claude Opus 5 — best quality, highest cost' },
  { id: 'claude-sonnet-5',           label: 'Claude Sonnet 5 — strong quality, balanced cost' },
  { id: 'claude-opus-4-8',           label: 'Claude Opus 4.8' },
  { id: 'claude-sonnet-4-6',         label: 'Claude Sonnet 4.6' },
  { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 — fastest, cheapest' },
];

export interface ModelSettings {
  fast: string;
  answer: string;
}

export const DEFAULT_MODEL_SETTINGS: ModelSettings = {
  fast: 'claude-haiku-4-5-20251001',
  answer: 'claude-opus-5',
};

const STORAGE_KEY = 'aiModelSettings';

export async function getModelSettings(): Promise<ModelSettings> {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY], (result: { [key: string]: any }) => {
      const stored = result[STORAGE_KEY] as Partial<ModelSettings> | undefined;
      resolve({
        fast: stored?.fast || DEFAULT_MODEL_SETTINGS.fast,
        answer: stored?.answer || DEFAULT_MODEL_SETTINGS.answer,
      });
    });
  });
}

export async function saveModelSettings(settings: ModelSettings): Promise<void> {
  return new Promise((resolve) => chrome.storage.local.set({ [STORAGE_KEY]: settings }, () => resolve()));
}

// Models that support adaptive thinking + output_config.effort. Turning this on for
// answer generation lets the model actually reason about what the question is asking
// before writing prose, instead of pattern-matching straight to an answer.
const ADAPTIVE_THINKING_MODELS = new Set([
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-fable-5',
  'claude-mythos-5',
]);

export function supportsAdaptiveThinking(modelId: string): boolean {
  return ADAPTIVE_THINKING_MODELS.has(modelId);
}

// Extracts the first text block from a Claude response's content array.
// Required once thinking is enabled — the model can (and often does) emit a
// leading `thinking` block, so `content[0]` is no longer safely the answer text.
export function firstTextBlock(content: Array<{ type: string; text?: string }> | undefined): string {
  return content?.find((b) => b.type === 'text')?.text || '';
}
