import { frameSecondsFor, wordCount } from "../pipeline/timing.js";
import { estimateStepUsd } from "./registry.js";
import {
  parseArgsJson,
  SCENE_ROUTES,
  TEMPLATE_TYPES,
  type PatchAction,
  type Plan,
  type SceneRoute,
  type SupervisorPatch,
} from "./schemas.js";

/**
 * Guardrails: code-side validation of everything the AI (or the user) proposes,
 * before it changes a run. Violations are plain sentences, fed back to the model
 * once; a second invalid answer falls back to a safe code default.
 */

export const LIMITS = {
  minScenes: 2,
  maxScenes: 12,
  /** One scene's narration (about 36 s at 150 wpm). */
  maxSceneWords: 90,
  maxPatchesPerScene: 3,
  maxSupervisorCalls: 10,
  maxActiveNodes: 60,
  maxSplit: 3,
  /** Whole video: at most this much longer / shorter than the requested length. */
  overLength: 1.25,
  underLength: 0.6,
  maxVideoSeconds: 5 * 60,
};

/** Planned seconds of a scene before its audio exists (narration at the configured wpm). */
export function plannedSeconds(narration: string): number {
  return frameSecondsFor(narration);
}

export function validatePlan(plan: Pick<Plan, "scenes">, targetSeconds: number): string[] {
  const v: string[] = [];
  const n = plan.scenes.length;
  if (n < LIMITS.minScenes || n > LIMITS.maxScenes) {
    v.push(`The plan has ${n} scenes; use ${LIMITS.minScenes}-${LIMITS.maxScenes}.`);
  }
  const seen = new Set<string>();
  for (const [i, s] of plan.scenes.entries()) {
    const label = `Scene ${s.id || i + 1}`;
    if (seen.has(s.id)) v.push(`${label}: duplicate id.`);
    seen.add(s.id);
    if (!(SCENE_ROUTES as readonly string[]).includes(s.route)) v.push(`${label}: unknown route "${s.route}".`);
    const words = wordCount(s.narration ?? "");
    if (words === 0) v.push(`${label}: narration is empty.`);
    if (words > LIMITS.maxSceneWords) {
      v.push(`${label}: narration has ${words} words; keep each scene under ${LIMITS.maxSceneWords} (split it instead).`);
    }
    if (/[=^_\\{}]|\$/.test(s.narration ?? "")) {
      v.push(`${label}: narration must be speakable words (say "x squared", not "x^2"; no symbols or LaTeX).`);
    }
    const comps = "components" in s ? (s as Plan["scenes"][number]).components ?? [] : [];
    if (s.route === "scene.template") {
      if (comps.length === 0 || comps.length > 2) {
        v.push(`${label}: scene.template needs 1-2 components (it has ${comps.length}).`);
      }
      for (const c of comps) {
        if (!(TEMPLATE_TYPES as readonly string[]).includes(c.type)) v.push(`${label}: unknown component ${c.type}.`);
        else if (c.argsJson && Object.keys(parseArgsJson(c.argsJson)).length === 0 && c.argsJson.trim() !== "{}") {
          v.push(`${label}: argsJson of ${c.type} is not a JSON object.`);
        }
      }
    }
  }
  const total = plan.scenes.reduce((sum, s) => sum + plannedSeconds(s.narration ?? ""), 0);
  if (total > Math.min(LIMITS.maxVideoSeconds, targetSeconds * LIMITS.overLength)) {
    v.push(`The narration takes about ${Math.round(total)} s but the video should be about ${targetSeconds} s: shorten it.`);
  } else if (total < targetSeconds * LIMITS.underLength) {
    v.push(`The narration takes only about ${Math.round(total)} s for a ${targetSeconds} s video: explain more.`);
  }
  return v;
}

// ---- supervisor patches ------------------------------------------------------------------

export type SupervisorTrigger = "check_failed" | "render_failed" | "qa_major" | "node_failed";

export interface SceneState {
  sceneId: string;
  route: SceneRoute;
  narration: string;
  patches: number;
  /** Actions already applied to this scene (oldest first). */
  tried: PatchAction["type"][];
  /** A sub-scene of a split can't be split again. */
  isSplitPart: boolean;
  hasRenderedClip: boolean;
}

export interface PatchContext {
  trigger: SupervisorTrigger;
  scenes: Map<string, SceneState>;
  supervisorCalls: number;
  budgetLeftUsd: number;
  /** Seconds of all live scenes now. */
  videoSeconds: number;
  maxVideoSeconds: number;
  optionalNodes: Set<string>;
  activeNodes: number;
}

const ALLOWED: Record<SupervisorTrigger, PatchAction["type"][]> = {
  check_failed: ["reroute_scene", "simplify_scene", "split_scene", "escalate_fix", "renarrate_scene", "accept_degraded", "skip_node"],
  render_failed: ["reroute_scene", "simplify_scene", "split_scene", "escalate_fix", "accept_degraded", "skip_node"],
  node_failed: ["reroute_scene", "simplify_scene", "split_scene", "escalate_fix", "accept_degraded", "skip_node"],
  qa_major: ["reroute_scene", "simplify_scene", "split_scene", "renarrate_scene", "accept_degraded", "skip_node"],
};

export function allowedActions(trigger: SupervisorTrigger): PatchAction["type"][] {
  return ALLOWED[trigger];
}

/** Rough cost of an action: the steps it creates. */
export function actionCostUsd(a: PatchAction): number {
  const sceneBuild = estimateStepUsd("build") + estimateStepUsd("qa") + 0.5 * estimateStepUsd("fix");
  switch (a.type) {
    case "reroute_scene":
      return a.route === "scene.template" ? estimateStepUsd("qa") : sceneBuild;
    case "simplify_scene":
      return sceneBuild;
    case "split_scene":
      return (a.into?.length || 2) * (sceneBuild + estimateStepUsd("narrate"));
    case "escalate_fix":
      return estimateStepUsd("build", "expert") + estimateStepUsd("qa");
    case "renarrate_scene":
      return estimateStepUsd("narrate") + estimateStepUsd("qa");
    default:
      return 0;
  }
}

export function validatePatch(patch: SupervisorPatch, ctx: PatchContext): string[] {
  const v: string[] = [];
  if (patch.actions.length === 0) v.push("Return at least one action.");
  if (ctx.supervisorCalls >= LIMITS.maxSupervisorCalls) {
    v.push(`The run reached ${LIMITS.maxSupervisorCalls} supervisor decisions: only accept_degraded is allowed.`);
  }
  const allowed = new Set(ALLOWED[ctx.trigger]);
  const perScene = new Map<string, number>();
  let cost = 0;
  let addedSeconds = 0;
  let addedNodes = 0;

  for (const a of patch.actions) {
    const label = `${a.type} on ${a.scene}`;
    if (!allowed.has(a.type)) {
      v.push(`${label}: not allowed for this problem (allowed: ${[...allowed].join(", ")}).`);
      continue;
    }
    if (a.type === "skip_node") {
      if (!ctx.optionalNodes.has(a.scene)) v.push(`${label}: only optional steps can be skipped (${[...ctx.optionalNodes].join(", ") || "none"}).`);
      continue;
    }
    const s = ctx.scenes.get(a.scene);
    if (!s) {
      v.push(`${label}: unknown scene.`);
      continue;
    }
    perScene.set(a.scene, (perScene.get(a.scene) ?? 0) + 1);
    if (perScene.get(a.scene)! > 1) v.push(`${label}: one action per scene.`);
    if (a.type !== "accept_degraded" && s.patches >= LIMITS.maxPatchesPerScene) {
      v.push(`${label}: scene ${a.scene} already had ${s.patches} changes; only accept_degraded is left.`);
    }
    if (a.type !== "accept_degraded" && ctx.supervisorCalls >= LIMITS.maxSupervisorCalls) continue;

    switch (a.type) {
      case "reroute_scene":
        if (!(SCENE_ROUTES as readonly string[]).includes(a.route)) v.push(`${label}: unknown route "${a.route}".`);
        else if (a.route === s.route) v.push(`${label}: the scene already uses ${a.route}.`);
        if (a.route === "scene.template" && !a.changes.trim()) {
          v.push(`${label}: rerouting to scene.template needs "changes" naming the components and their arguments.`);
        }
        addedNodes += 4;
        break;
      case "simplify_scene":
        if (!a.changes.trim()) v.push(`${label}: say concretely what to simplify in "changes".`);
        addedNodes += 4;
        break;
      case "split_scene":
        if (s.isSplitPart) v.push(`${label}: a part of a split scene can't be split again.`);
        if (a.into.length < 2 || a.into.length > LIMITS.maxSplit) v.push(`${label}: split into 2-${LIMITS.maxSplit} scenes.`);
        for (const part of a.into) {
          if (!part.narration.trim()) v.push(`${label}: every part needs narration.`);
          if (!(SCENE_ROUTES as readonly string[]).includes(part.route)) v.push(`${label}: unknown route "${part.route}".`);
        }
        addedSeconds += a.into.reduce((t, p) => t + plannedSeconds(p.narration), 0) - plannedSeconds(s.narration);
        addedNodes += 6 * a.into.length;
        break;
      case "escalate_fix":
        if (s.tried.includes("escalate_fix")) v.push(`${label}: the expert fix was already used for this scene.`);
        else if (!s.tried.some((t) => t === "reroute_scene" || t === "simplify_scene" || t === "split_scene")) {
          v.push(`${label}: try reroute_scene or simplify_scene before the expert fix.`);
        }
        addedNodes += 4;
        break;
      case "renarrate_scene":
        if (!a.narration.trim()) v.push(`${label}: give the new narration.`);
        else if (wordCount(a.narration) >= wordCount(s.narration)) v.push(`${label}: the new narration must be shorter.`);
        addedSeconds += plannedSeconds(a.narration) - plannedSeconds(s.narration);
        addedNodes += 5;
        break;
      case "accept_degraded":
        addedNodes += 1;
        break;
    }
    cost += actionCostUsd(a);
  }
  if (cost > ctx.budgetLeftUsd) {
    v.push(`These actions cost about $${cost.toFixed(2)} but only $${ctx.budgetLeftUsd.toFixed(2)} is left: choose cheaper ones (scene.template, accept_degraded).`);
  }
  if (ctx.videoSeconds + addedSeconds > ctx.maxVideoSeconds) {
    v.push(`The video would run about ${Math.round(ctx.videoSeconds + addedSeconds)} s, over the ${ctx.maxVideoSeconds} s limit.`);
  }
  if (ctx.activeNodes + addedNodes > LIMITS.maxActiveNodes) {
    v.push(`The run would exceed ${LIMITS.maxActiveNodes} steps: prefer accept_degraded or scene.template.`);
  }
  return v;
}

/** Safe default when the supervisor fails or keeps proposing invalid patches. */
export function defaultPatch(sceneIds: string[], reason: string): SupervisorPatch {
  return {
    reason,
    actions: sceneIds.map((scene) => ({ type: "accept_degraded" as const, scene, route: "", changes: "", narration: "", into: [] })),
  };
}
