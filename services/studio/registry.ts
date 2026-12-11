import { resolveModel, type ClaudeTask } from "../llm/claude.js";
import { costUsd } from "../llm/pricing.js";
import type { QueueName } from "../orchestrator/graph.js";
import type { SceneRoute } from "./schemas.js";

/**
 * Capability registry of planned runs: every step a run's graph can contain, with
 * its queue (resource class), retry budget and expected cost; plus the scene routes
 * the planner and the supervisor may choose from.
 */

export type StepRoute =
  | "intake" | "research" | "plan"
  | "narrate" | "build" | "check" | "fix" | "render" | "qa" | "supervise" | "degrade"
  | "assemble" | "qafinal" | "deliver" | "refine";

interface StepDef {
  queue: QueueName;
  maxAttempts: number;
  /** Token profile of one call (measured or estimated), priced with the task's model. */
  cost?: { task: ClaudeTask; input: number; cacheRead?: number; cacheWrite?: number; output: number };
  fixedUsd?: number;
}

export const STEPS: Record<StepRoute, StepDef> = {
  intake: { queue: "llm", maxAttempts: 5, cost: { task: "intake", input: 1_500, output: 700 } },
  research: { queue: "llm", maxAttempts: 5, cost: { task: "research", input: 900, output: 1_500 } },
  plan: { queue: "llm", maxAttempts: 5, cost: { task: "plan", input: 2_000, cacheWrite: 6_000, output: 6_500 } },
  // Text to speech is billed per character: about $0.005 for one scene.
  narrate: { queue: "io", maxAttempts: 5, fixedUsd: 0.006 },
  build: { queue: "llm", maxAttempts: 5, cost: { task: "scene", input: 2_500, cacheRead: 18_000, output: 3_800 } },
  check: { queue: "render", maxAttempts: 3 },
  fix: { queue: "llm", maxAttempts: 5, cost: { task: "fix", input: 4_500, cacheRead: 18_000, output: 3_800 } },
  render: { queue: "render", maxAttempts: 3 },
  qa: { queue: "llm", maxAttempts: 5, cost: { task: "qa", input: 3_600, output: 500 } },
  supervise: { queue: "llm", maxAttempts: 5, cost: { task: "supervisor", input: 4_500, output: 900 } },
  degrade: { queue: "render", maxAttempts: 3 },
  assemble: { queue: "render", maxAttempts: 3 },
  qafinal: { queue: "llm", maxAttempts: 5, cost: { task: "qa", input: 10_000, output: 900 } },
  deliver: { queue: "io", maxAttempts: 5 },
  refine: { queue: "llm", maxAttempts: 5, cost: { task: "planedit", input: 6_000, output: 2_500 } },
};

/** The Opus fix (escalate_fix) costs more than a normal build. */
const EXPERT_FIX = { task: "fix_expert" as ClaudeTask, input: 6_000, cacheRead: 18_000, output: 4_500 };

function price(p: NonNullable<StepDef["cost"]>): number {
  return costUsd(resolveModel(p.task), {
    inputTokens: p.input,
    outputTokens: p.output,
    cacheReadTokens: p.cacheRead ?? 0,
    cacheWrite5mTokens: p.cacheWrite ?? 0,
    cacheWrite1hTokens: 0,
  }).usd;
}

/** Expected cost of one step; `mode` matters for build (template: no AI; expert: Opus). */
export function estimateStepUsd(route: StepRoute, mode?: string): number {
  const def = STEPS[route];
  if (route === "build" && (mode === "template" || mode === "retime" || mode === "degrade")) return 0;
  if (route === "build" && mode === "expert") return price(EXPERT_FIX);
  if (def.fixedUsd !== undefined) return def.fixedUsd;
  return def.cost ? price(def.cost) : 0;
}

export function isStepRoute(route: string): route is StepRoute {
  return route in STEPS;
}

// ---- scene routes ---------------------------------------------------------------------

export interface SceneRouteDef {
  route: SceneRoute;
  /** One line for the planner and the supervisor. */
  use: string;
  /** Python base class of the scene. */
  base: "VVScene" | "VVScene3D" | "TemplateScene";
  /** Specialist section of the knowledge pack (services/knowledge/routes/<file>.md). */
  pack?: string;
  aiCode: boolean;
}

export const SCENE_ROUTE_DEFS: Record<SceneRoute, SceneRouteDef> = {
  "scene.template": {
    route: "scene.template", base: "TemplateScene", aiCode: false,
    use: "No generated code: the scene is built from its `components` (1-2 items + optional caption). Cheapest and most reliable. Title cards, bullet points, worked equations (StepEquation), formula boxes, fraction bars, number lines, standard triangles, graphs of a formula, free-body diagrams, lens and refraction diagrams, short code listings.",
  },
  "scene.math": {
    route: "scene.math", base: "VVScene", aiCode: true, pack: "math",
    use: "Equation-heavy reasoning: step-by-step algebra, transforming expressions, geometric proofs with moving parts, worked examples that need custom highlighting.",
  },
  "scene.graph": {
    route: "scene.graph", base: "VVScene", aiCode: true, pack: "graph",
    use: "Plots: functions, motion graphs (s-t, v-t), slopes and areas under curves, data and comparisons, values traced along a curve.",
  },
  "scene.diagram": {
    route: "scene.diagram", base: "VVScene", aiCode: true, pack: "diagram",
    use: "Physics and geometry diagrams with custom motion: forces and motion, rays and optics, circuits, apparatus, labelled processes, constructions.",
  },
  "scene.code": {
    route: "scene.code", base: "VVScene", aiCode: true, pack: "code",
    use: "Code walkthroughs: a short program (Python by default) shown with highlighted steps, variables changing, and its output.",
  },
  "scene.3d": {
    route: "scene.3d", base: "VVScene3D", aiCode: true, pack: "3d",
    use: "3D: solids and their nets, surfaces, 3D vectors and coordinates, rotating views. Slower to render; use when depth actually teaches something.",
  },
  "scene.custom": {
    route: "scene.custom", base: "VVScene", aiCode: true,
    use: "Anything else that needs bespoke animation and fits none of the above.",
  },
};

/** Route catalog text for planner / supervisor prompts. */
export function routeCatalog(): string {
  return Object.values(SCENE_ROUTE_DEFS).map((d) => `- ${d.route}: ${d.use}`).join("\n");
}
