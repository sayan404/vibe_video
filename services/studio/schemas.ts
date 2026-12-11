import { z } from "zod";

/**
 * Data contracts of planned runs (milestone 5). The schemas sent to Claude as
 * structured outputs stay simple (objects, arrays, strings, enums): free-form
 * component arguments travel as JSON strings and are parsed by code.
 */

export const SCENE_ROUTES = [
  "scene.template",
  "scene.math",
  "scene.graph",
  "scene.diagram",
  "scene.code",
  "scene.3d",
  "scene.custom",
] as const;
export type SceneRoute = (typeof SCENE_ROUTES)[number];

/** Component types TemplateScene can build (python/manim_renderer/vv_components/template.py). */
export const TEMPLATE_TYPES = [
  "TitleCard", "BulletList", "TextBlock", "StepEquation", "FormulaBox", "NumberLineDiagram", "FractionBar",
  "LabeledTriangle", "FunctionGraph", "FreeBodyDiagram", "LensRayDiagram", "RefractionDiagram", "CodeWalkthrough",
] as const;
export type TemplateType = (typeof TEMPLATE_TYPES)[number];

// ---- intake ---------------------------------------------------------------------------

export const IntakeQuestionSchema = z.object({
  id: z.string().describe("short id, e.g. q1"),
  question: z.string(),
  options: z.array(z.string()).describe("2-4 suggested answers; empty for a free answer"),
});
export type IntakeQuestion = z.infer<typeof IntakeQuestionSchema>;

export const BriefSchema = z.object({
  title: z.string().describe("video title shown on screen, at most 8 words"),
  topic: z.string().describe("the topic restated precisely"),
  goals: z.array(z.string()).describe("2-4 learning goals, each one sentence a student can be tested on"),
  mustCover: z.array(z.string()).describe("facts, formulas or examples the video must include"),
  misconceptions: z.array(z.string()).describe("common student mistakes worth addressing (0-2)"),
  needsResearch: z.boolean().describe("true only for factual details that must be checked (constants, history, data)"),
  questions: z.array(IntakeQuestionSchema).describe("at most 2 questions, ONLY if the request cannot be planned without them"),
  notes: z.string().describe("anything else the planner should know; empty if nothing"),
});
export type Brief = z.infer<typeof BriefSchema>;

// ---- plan -----------------------------------------------------------------------------

export const ComponentSchema = z.object({
  type: z.enum(TEMPLATE_TYPES),
  argsJson: z.string().describe("JSON object with the component's arguments, e.g. {\"numerator\": 1, \"denominator\": 2}"),
});
export type PlannedComponent = z.infer<typeof ComponentSchema>;

export const SceneSpecSchema = z.object({
  id: z.string().describe("s1, s2, ... in order"),
  title: z.string().describe("heading shown on screen, at most 6 words"),
  goal: z.string().describe("what the student understands after this scene, one sentence"),
  route: z.enum(SCENE_ROUTES),
  narration: z.string().describe("exactly what the voice says in this scene: plain spoken English, no symbols"),
  visual: z.string().describe("what the viewer sees, in order: objects, motion, highlights, positions"),
  components: z.array(ComponentSchema).describe("library components: the whole scene for scene.template, suggestions for other routes"),
  caption: z.string().describe("optional key point shown in a caption bar; empty for none"),
  startState: z.string().describe("what is on screen when the scene starts (usually empty)"),
  endState: z.string().describe("what remains at the end, for continuity with the next scene"),
  qa: z.enum(["full", "none"]).describe("visual check after rendering: full for anything non-trivial"),
});
export type SceneSpec = z.infer<typeof SceneSpecSchema>;

export const PlanSchema = z.object({
  title: z.string(),
  summary: z.string().describe("two sentences: what the video teaches and how"),
  style: z.string().describe("visual style notes shared by all scenes: colours per quantity, recurring objects"),
  scenes: z.array(SceneSpecSchema),
  qaFinal: z.boolean().describe("true to review the whole finished video once (adds a small cost)"),
});
export type Plan = z.infer<typeof PlanSchema>;

// ---- checks after rendering ------------------------------------------------------------

export const QaVerdictSchema = z.object({
  verdict: z.enum(["ok", "minor", "major"]).describe("major = wrong meaning, unreadable, or missing the scene's point"),
  findings: z.array(z.string()).describe("concrete problems seen in the frames; empty if none"),
});
export type QaVerdict = z.infer<typeof QaVerdictSchema>;

export const FinalQaSchema = z.object({
  score: z.number().describe("1-5 overall quality"),
  findings: z.array(z.string()),
});
export type FinalQa = z.infer<typeof FinalQaSchema>;

// ---- supervisor ------------------------------------------------------------------------

export const PATCH_ACTIONS = [
  "reroute_scene",
  "simplify_scene",
  "split_scene",
  "escalate_fix",
  "renarrate_scene",
  "accept_degraded",
  "skip_node",
] as const;
export type PatchActionType = (typeof PATCH_ACTIONS)[number];

export const SubSceneSchema = z.object({
  title: z.string(),
  goal: z.string(),
  route: z.enum(SCENE_ROUTES),
  narration: z.string(),
  visual: z.string(),
});

export const PatchActionSchema = z.object({
  type: z.enum(PATCH_ACTIONS),
  scene: z.string().describe("scene id the action applies to (for skip_node: the node id)"),
  route: z.string().describe("reroute_scene: the new route; otherwise empty"),
  changes: z.string().describe("simplify_scene / reroute_scene: what to change, concretely; otherwise empty"),
  narration: z.string().describe("renarrate_scene: the new, shorter narration; otherwise empty"),
  into: z.array(SubSceneSchema).describe("split_scene: 2-3 replacement scenes; otherwise empty"),
});
export type PatchAction = z.infer<typeof PatchActionSchema>;

export const SupervisorPatchSchema = z.object({
  reason: z.string().describe("one or two sentences, shown in the run's history"),
  actions: z.array(PatchActionSchema),
});
export type SupervisorPatch = z.infer<typeof SupervisorPatchSchema>;

// ---- refinement after delivery ----------------------------------------------------------

export const RefineEditSchema = z.object({
  type: z.enum(["edit", "insert_after", "remove"]),
  scene: z.string().describe("existing scene id (insert_after: the new scene goes after it)"),
  title: z.string().describe("new title, or empty to keep"),
  goal: z.string().describe("new goal, or empty to keep"),
  narration: z.string().describe("new narration, or empty to keep"),
  visual: z.string().describe("new visual description, or empty to keep"),
  route: z.string().describe("new route, or empty to keep"),
  notes: z.string().describe("extra instructions for rebuilding the scene; empty if none"),
});
export type RefineEdit = z.infer<typeof RefineEditSchema>;

export const RefinePlanSchema = z.object({
  summary: z.string().describe("one sentence describing the change, shown to the user"),
  edits: z.array(RefineEditSchema),
});
export type RefinePlan = z.infer<typeof RefinePlanSchema>;

// ---- user-editable plan (review screen) ---------------------------------------------------

/** What the review screen may send back: scene cards in the new order, with edits. */
export const PlanEditSchema = z.object({
  title: z.string().min(1).max(120),
  scenes: z
    .array(
      z.object({
        id: z.string().min(1).max(20),
        title: z.string().min(1).max(80),
        goal: z.string().min(1).max(400),
        route: z.enum(SCENE_ROUTES),
        narration: z.string().min(1).max(1500),
        visual: z.string().max(2000),
        caption: z.string().max(120).optional(),
      })
    )
    .min(1)
    .max(14),
});
export type PlanEdit = z.infer<typeof PlanEditSchema>;

export function parseArgsJson(argsJson: string): Record<string, unknown> {
  try {
    const v = JSON.parse(argsJson || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
