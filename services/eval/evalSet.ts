import type { TopicResearchInput } from "../gemini/research.js";

/**
 * Fixed curriculum prompts for comparing pipeline changes (docs/HLD.md section 3.5).
 * Change this set only on purpose: results are compared across runs of it.
 */
export interface EvalCase {
  id: string;
  title: string;
  input: TopicResearchInput;
  /** What a reviewer checks when watching the video. */
  checks: string[];
}

export const EVAL_SET: EvalCase[] = [
  {
    id: "cbse6-fractions",
    title: "CBSE 6 Math: adding fractions with unlike denominators",
    input: {
      topic: "Adding fractions with unlike denominators",
      targetAudience: "beginner",
      desiredDurationMinutes: 1,
      curriculum: { board: "CBSE", classLevel: 6, subject: "math", chapter: "Fractions" },
    },
    checks: ["Uses a common denominator (LCM) correctly", "Fraction bars or number line match the numbers", "Worked example ends at the right sum"],
  },
  {
    id: "icse10-pythagoras",
    title: "ICSE 10 Math: Pythagoras theorem and its converse",
    input: {
      topic: "Pythagoras theorem and its converse",
      targetAudience: "intermediate",
      desiredDurationMinutes: 1.5,
      curriculum: { board: "ICSE", classLevel: 10, subject: "math", chapter: "Pythagoras Theorem" },
    },
    checks: ["Right angle marked on the correct vertex", "Hypotenuse labelled correctly", "Converse stated, not just the theorem"],
  },
  {
    id: "cbse9-newton2",
    title: "CBSE 9 Physics: Newton's second law with a v-t graph",
    input: {
      topic: "Newton's second law of motion, using a velocity-time graph",
      targetAudience: "intermediate",
      desiredDurationMinutes: 1.5,
      curriculum: { board: "CBSE", classLevel: 9, subject: "physics", chapter: "Force and Laws of Motion" },
    },
    checks: ["F = ma with SI units", "Slope of the v-t graph shown as acceleration", "Force arrows point the right way"],
  },
  {
    id: "wbchse12-derivative",
    title: "WBCHSE 12 Math: derivative as the slope of the tangent",
    input: {
      topic: "The derivative as the slope of the tangent line",
      targetAudience: "advanced",
      desiredDurationMinutes: 1.5,
      curriculum: { board: "WBCHSE", classLevel: 12, subject: "math", chapter: "Differentiation" },
    },
    checks: ["Tangent moves along the curve", "Slope readout matches f'(x)", "Limit idea of secant to tangent"],
  },
  {
    id: "vague-refraction",
    title: "Vague prompt: \"explain refraction\" (CBSE 10 Physics)",
    input: {
      topic: "explain refraction",
      targetAudience: "intermediate",
      desiredDurationMinutes: 1,
      curriculum: { board: "CBSE", classLevel: 10, subject: "physics" },
    },
    checks: ["Ray bends towards the normal entering a denser medium", "Angles of incidence/refraction measured from the normal", "Snell's law or refractive index stated correctly"],
  },
];

/** Settings compared by the eval (cost experiments from the milestone 4 plan). */
export const VARIANTS: Record<string, { description: string; env: Record<string, string> }> = {
  baseline: { description: "Current defaults (Opus codegen, snippets on)", env: {} },
  "sonnet-codegen": {
    description: "Sonnet writes the Manim script instead of Opus",
    env: { VV_CLAUDE_MODEL_CODEGEN: "claude-sonnet-5-5" },
  },
  "no-snippets": { description: "Skip phase 3.5 (per-frame snippets)", env: { VV_SNIPPETS: "off" } },
  "sonnet-no-snippets": {
    description: "Sonnet codegen and no snippets",
    env: { VV_CLAUDE_MODEL_CODEGEN: "claude-sonnet-5-5", VV_SNIPPETS: "off" },
  },
};

/** Rough cost per case from the first measured video ($0.63 with Opus codegen and snippets). */
export const ESTIMATED_USD_PER_CASE = 0.8;

/** The whole eval never spends more than this (owner's limit: $1-2). --max-usd can only lower it. */
export const EVAL_MAX_USD = 2;
/** Kept back per case: a run is checked before each step, so it can overshoot by one step (codegen is the largest). */
export const STEP_RESERVE_USD = 0.5;
/** A case is started only if at least this much budget is left for it. */
export const MIN_CASE_USD = 0.3;
/** Cases run when --cases is not given: one Math, one Physics. */
export const DEFAULT_CASES = ["cbse6-fractions", "cbse9-newton2"];
