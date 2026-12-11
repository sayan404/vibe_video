import { resolveModel, type ClaudeTask } from "../llm/claude.js";
import { costUsd } from "../llm/pricing.js";
import { RUN_ALL_CHAIN, type ExportPhaseId } from "../orchestrator/graph.js";

/**
 * Expected AI cost of each pipeline step, used by the run budget gate: a step starts
 * only if what the run has spent plus this estimate fits the budget. Without it a run
 * could pay for codegen (the costliest step) and then be stopped before the render.
 *
 * The token counts were measured on the 2026-12-11 baseline eval (1-1.5 min videos)
 * and are priced with whichever model the step is configured to use, so switching a
 * task's model (VV_CLAUDE_MODEL_<TASK>) changes its estimate.
 */
interface StepProfile {
  task: ClaudeTask;
  calls: number;
  inputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

const PROFILES: Partial<Record<ExportPhaseId, StepProfile>> = {
  phase1_research: { task: "research", calls: 1, inputTokens: 800, cacheWriteTokens: 0, outputTokens: 1_500 },
  phase2_storyboard: { task: "storyboard", calls: 1, inputTokens: 200, cacheWriteTokens: 2_500, outputTokens: 4_500 },
  phase3_5_complex_anim: { task: "snippet", calls: 6, inputTokens: 1_000, cacheWriteTokens: 750, outputTokens: 15_000 },
  phase3_manim_codegen: { task: "codegen", calls: 1, inputTokens: 200, cacheWriteTokens: 20_000, outputTokens: 26_000 },
  // One repair is typical (the cost of the render itself is not AI).
  phase4_manim_render: { task: "repair", calls: 1, inputTokens: 12_000, cacheWriteTokens: 16_000, outputTokens: 8_000 },
  phase5_video_critique: { task: "critique", calls: 1, inputTokens: 20_000, cacheWriteTokens: 0, outputTokens: 2_500 },
  phase6_iteration: { task: "iteration", calls: 1, inputTokens: 12_000, cacheWriteTokens: 16_000, outputTokens: 26_000 },
  phase8_refinement: { task: "refinement", calls: 1, inputTokens: 12_000, cacheWriteTokens: 16_000, outputTokens: 26_000 },
};

/** Text to speech is billed per character, not per token: about $0.02-0.03 per minute of video. */
const FIXED_USD: Partial<Record<ExportPhaseId, number>> = {
  phase9_audio: 0.04,
};

function snippetsOff(): boolean {
  return ["off", "0", "false"].includes((process.env.VV_SNIPPETS ?? "").trim().toLowerCase());
}

export function estimateStepUsd(phase: ExportPhaseId): number {
  if (phase === "phase3_5_complex_anim" && snippetsOff()) return 0;
  const fixed = FIXED_USD[phase];
  if (fixed !== undefined) return fixed;
  const p = PROFILES[phase];
  if (!p) return 0;
  const { usd } = costUsd(resolveModel(p.task), {
    inputTokens: p.inputTokens,
    outputTokens: p.outputTokens,
    cacheReadTokens: 0,
    cacheWrite5mTokens: p.cacheWriteTokens,
    cacheWrite1hTokens: 0,
  });
  return usd * p.calls;
}

/** Expected cost of one full video ("Generate") with the current model settings. */
export function estimateRunUsd(steps: readonly ExportPhaseId[] = RUN_ALL_CHAIN): number {
  return steps.reduce((sum, s) => sum + estimateStepUsd(s), 0);
}
