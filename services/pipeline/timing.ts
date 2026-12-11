/**
 * Timing follows the narration: each storyboard frame lasts as long as its
 * voiceover takes to say at a steady teaching pace, plus a short visual beat.
 *
 * The first real video ran 102 s against a 60 s target because frame durations
 * were guessed and the narration did not fit them. Here the narration is budgeted
 * against the target length, and frame durations are derived from it.
 */

export interface NarratedFrame {
  frameId: number;
  voiceoverScript: string;
  durationSeconds: number;
}

/** Words per minute for narration (and for reading captions). */
export function narrationWpm(): number {
  const n = Number(process.env.VV_NARRATION_WPM);
  return Number.isFinite(n) && n >= 80 && n <= 220 ? n : 150;
}

/** Extra seconds per frame beyond speaking time: lead-in, settle, and the 0.5 s fade out. */
export const FRAME_BEAT_SECONDS = 1.2;
export const MIN_FRAME_SECONDS = 3;
/** Narration may run this much over the word budget before it is sent back for trimming. */
export const BUDGET_TOLERANCE = 1.15;

export function wordCount(text: string): number {
  // \p{M}: Devanagari / Bengali vowel signs and viramas are marks, not letters.
  const words = text.trim().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’.,%-]*/gu);
  return words ? words.length : 0;
}

export function speakingSeconds(text: string, wpm = narrationWpm()): number {
  return (wordCount(text) / wpm) * 60;
}

/** Frame length for a narration: speaking time + beat, rounded up to 0.5 s, at least 3 s. */
export function frameSecondsFor(text: string, wpm = narrationWpm()): number {
  const raw = speakingSeconds(text, wpm) + FRAME_BEAT_SECONDS;
  return Math.max(MIN_FRAME_SECONDS, Math.ceil(raw * 2) / 2);
}

export interface NarrationBudget {
  targetSeconds: number;
  budgetWords: number;
  totalWords: number;
  /** Seconds the video will run with narration-driven timing. */
  projectedSeconds: number;
  overBudget: boolean;
  perFrame: Array<{ frameId: number; words: number; seconds: number }>;
}

/**
 * Words available for narration in a video of `targetSeconds`, leaving room for each
 * frame's beat.
 */
export function wordBudget(targetSeconds: number, frameCount: number, wpm = narrationWpm()): number {
  const speaking = Math.max(targetSeconds - frameCount * FRAME_BEAT_SECONDS, targetSeconds * 0.6);
  return Math.floor((speaking * wpm) / 60);
}

export function checkNarrationBudget(frames: NarratedFrame[], targetSeconds: number, wpm = narrationWpm()): NarrationBudget {
  const perFrame = frames.map((f) => ({
    frameId: f.frameId,
    words: wordCount(f.voiceoverScript),
    seconds: frameSecondsFor(f.voiceoverScript, wpm),
  }));
  const totalWords = perFrame.reduce((s, f) => s + f.words, 0);
  const budgetWords = wordBudget(targetSeconds, frames.length, wpm);
  return {
    targetSeconds,
    budgetWords,
    totalWords,
    projectedSeconds: perFrame.reduce((s, f) => s + f.seconds, 0),
    overBudget: totalWords > budgetWords * BUDGET_TOLERANCE,
    perFrame,
  };
}

/** Feedback for the storyboard model when the narration is too long. */
export function budgetFeedback(b: NarrationBudget): string {
  const lines = b.perFrame.map((f) => `- Frame ${f.frameId}: ${f.words} words`).join("\n");
  return [
    `NARRATION TOO LONG: the voiceover has ${b.totalWords} words, but a ${Math.round(b.targetSeconds)} s video`,
    `allows about ${b.budgetWords} words at ${narrationWpm()} words per minute (it would run ${Math.round(b.projectedSeconds)} s).`,
    "Rewrite the storyboard with shorter voiceoverScript text: cut repetition and side remarks, keep every",
    "learning objective and every frame's key idea. Return the complete JSON array again.",
    "Current word counts:",
    lines,
  ].join("\n");
}

/** Sets every frame's durationSeconds from its narration. Returns new frame objects. */
export function applyNarrationTiming<T extends NarratedFrame>(frames: T[], wpm = narrationWpm()): T[] {
  return frames.map((f) => ({ ...f, durationSeconds: frameSecondsFor(f.voiceoverScript, wpm) }));
}
