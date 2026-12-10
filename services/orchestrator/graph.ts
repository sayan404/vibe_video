/**
 * The steps (nodes) a run is made of, and how they depend on each other.
 *
 * Milestone 3 keeps today's pipeline: every run gets the same nodes, and "Generate"
 * runs the RUN_ALL chain. Milestone 5 replaces this fixed graph with one the AI
 * planner builds per video; the engine (store / executor) stays the same.
 */

export const PHASE_IDS = [
  "phase1_research",
  "phase2_storyboard",
  "phase3_5_complex_anim",
  "phase3_manim_codegen",
  "phase4_manim_render",
  "phase5_video_critique",
  "phase6_iteration",
  "phase7_export",
  "phase8_refinement",
  "phase9_audio",
] as const;

export type ExportPhaseId = (typeof PHASE_IDS)[number];

/** Resource class: each has its own number of parallel workers. */
export type QueueName = "llm" | "render" | "io";

export interface NodeDef {
  id: ExportPhaseId;
  /** Handler that runs the node. */
  route: string;
  queue: QueueName;
  /** Tries for transient errors (network, rate limits, overloaded API). */
  maxAttempts: number;
}

export const NODE_DEFS: Record<ExportPhaseId, NodeDef> = {
  phase1_research: { id: "phase1_research", route: "phase1_research", queue: "llm", maxAttempts: 5 },
  phase2_storyboard: { id: "phase2_storyboard", route: "phase2_storyboard", queue: "llm", maxAttempts: 5 },
  phase3_5_complex_anim: { id: "phase3_5_complex_anim", route: "phase3_5_complex_anim", queue: "llm", maxAttempts: 5 },
  phase3_manim_codegen: { id: "phase3_manim_codegen", route: "phase3_manim_codegen", queue: "llm", maxAttempts: 5 },
  // Render nodes include their own AI repair loop, so they sit on the render queue.
  phase4_manim_render: { id: "phase4_manim_render", route: "phase4_manim_render", queue: "render", maxAttempts: 3 },
  phase5_video_critique: { id: "phase5_video_critique", route: "phase5_video_critique", queue: "llm", maxAttempts: 5 },
  phase6_iteration: { id: "phase6_iteration", route: "phase6_iteration", queue: "render", maxAttempts: 3 },
  phase7_export: { id: "phase7_export", route: "phase7_export", queue: "io", maxAttempts: 5 },
  phase8_refinement: { id: "phase8_refinement", route: "phase8_refinement", queue: "render", maxAttempts: 3 },
  phase9_audio: { id: "phase9_audio", route: "phase9_audio", queue: "io", maxAttempts: 5 },
};

/** What "Generate" runs, in dependency order (each step waits for the one before). */
export const RUN_ALL_CHAIN: ExportPhaseId[] = [
  "phase1_research",
  "phase2_storyboard",
  "phase3_5_complex_anim",
  "phase3_manim_codegen",
  "phase4_manim_render",
  "phase7_export",
  "phase9_audio",
];

export function chainEdges(chain: readonly string[]): Array<[string, string]> {
  return chain.slice(1).map((to, i) => [chain[i]!, to]);
}

export function isExportPhaseId(phase: string): phase is ExportPhaseId {
  return (PHASE_IDS as readonly string[]).includes(phase);
}
