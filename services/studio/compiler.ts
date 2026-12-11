import type { GraphPatch, NewNode } from "../orchestrator/store.js";
import { STEPS, type StepRoute } from "./registry.js";

/**
 * Graph compiler: turns scenes (and supervisor / refine decisions) into exact steps
 * and dependencies. The AI never writes graph nodes; it picks routes and options,
 * and this code expands them, so every graph is valid by construction.
 *
 * Step ids (stable, readable, versioned):
 *   intake.1  research.1  plan.1
 *   narrate.s3.v1  build.s3.v1  check.s3.v1.1  fix.s3.v1.1  check.s3.v1.2  render.s3.v1  qa.s3.v1
 *   supervise.s3.1  degrade.s3.v2
 *   assemble.r0  qafinal.r0  deliver.r0   (r = delivery round: 0 first build, 1.. refinements)
 */

/** How a scene version's code is produced. */
export type BuildMode =
  | "write"     // Sonnet writes the scene (AI routes)
  | "template"  // spec -> TemplateScene, no AI
  | "expert"    // one Opus fix of the last attempt (escalate_fix)
  | "retime"    // previous code, new duration (renarrated scene)
  | "degrade";  // last good clip, or a title card with the narration

export function node(route: StepRoute, nodeId: string, sceneId: string | null, input: Record<string, unknown> = {},
  optional = false): NewNode {
  return { nodeId, route, queue: STEPS[route].queue, maxAttempts: STEPS[route].maxAttempts, sceneId, input, optional };
}

export const ids = {
  narrate: (s: string, v: number) => `narrate.${s}.v${v}`,
  build: (s: string, v: number) => `build.${s}.v${v}`,
  check: (s: string, v: number, n: number) => `check.${s}.v${v}.${n}`,
  fix: (s: string, v: number, n: number) => `fix.${s}.v${v}.${n}`,
  render: (s: string, v: number) => `render.${s}.v${v}`,
  qa: (s: string, v: number) => `qa.${s}.v${v}`,
  degrade: (s: string, v: number) => `degrade.${s}.v${v}`,
  assemble: (r: number) => `assemble.r${r}`,
  qafinal: (r: number) => `qafinal.r${r}`,
  deliver: (r: number) => `deliver.r${r}`,
};

export interface SceneChainOptions {
  sceneId: string;
  version: number;
  mode: BuildMode;
  /** New narration audio is needed (first build, renarrated, or new scene). */
  narrate: boolean;
  qa: boolean;
  /** The assemble step this scene feeds. */
  assembleId: string;
}

/** narrate -> build -> check -> render -> qa -> assemble (or degrade -> assemble). */
export function sceneChain(o: SceneChainOptions): Required<Pick<GraphPatch, "addNodes" | "addEdges">> {
  const { sceneId: s, version: v } = o;
  const nodes: NewNode[] = [];
  const edges: Array<[string, string]> = [];
  const input = { sceneId: s, version: v };
  let last: string | null = null;
  const link = (id: string) => {
    if (last) edges.push([last, id]);
    last = id;
  };
  if (o.narrate) {
    nodes.push(node("narrate", ids.narrate(s, v), s, input));
    link(ids.narrate(s, v));
  }
  if (o.mode === "degrade") {
    nodes.push(node("degrade", ids.degrade(s, v), s, input));
    link(ids.degrade(s, v));
  } else {
    nodes.push(node("build", ids.build(s, v), s, { ...input, mode: o.mode }));
    link(ids.build(s, v));
    nodes.push(node("check", ids.check(s, v, 1), s, { ...input, attempt: 1 }));
    link(ids.check(s, v, 1));
    nodes.push(node("render", ids.render(s, v), s, input));
    link(ids.render(s, v));
    if (o.qa) {
      // Optional: the supervisor may skip it when the budget is tight.
      nodes.push(node("qa", ids.qa(s, v), s, input, true));
      link(ids.qa(s, v));
    }
  }
  edges.push([last!, o.assembleId]);
  return { addNodes: nodes, addEdges: edges };
}

export interface BuildSceneRef {
  sceneId: string;
  version: number;
  mode: BuildMode;
  qa: boolean;
  narrate: boolean;
}

/** All scene chains + assemble -> qafinal (optional) -> deliver for one delivery round. */
export function compileBuild(scenes: BuildSceneRef[], round: number, qaFinal: boolean): GraphPatch {
  const assembleId = ids.assemble(round);
  const patch: Required<Pick<GraphPatch, "addNodes" | "addEdges">> = { addNodes: [], addEdges: [] };
  for (const s of scenes) {
    const c = sceneChain({ ...s, assembleId });
    patch.addNodes.push(...c.addNodes);
    patch.addEdges.push(...c.addEdges);
  }
  patch.addNodes.push(node("assemble", assembleId, null, { round }));
  if (qaFinal) {
    patch.addNodes.push(node("qafinal", ids.qafinal(round), null, { round }, true));
    patch.addEdges.push([assembleId, ids.qafinal(round)]);
    patch.addEdges.push([ids.qafinal(round), ids.deliver(round)]);
  }
  patch.addNodes.push(node("deliver", ids.deliver(round), null, { round }));
  patch.addEdges.push([assembleId, ids.deliver(round)]);
  return patch;
}

/**
 * Code's default for a failed check: one fix, then check again. The new check takes
 * over the old check's place in front of the render.
 */
export function fixAndRecheck(sceneId: string, version: number, attempt: number, kind: "error" | "quality"): GraphPatch {
  const oldCheck = ids.check(sceneId, version, attempt);
  const fixId = ids.fix(sceneId, version, attempt);
  const newCheck = ids.check(sceneId, version, attempt + 1);
  const input = { sceneId, version };
  return {
    addNodes: [
      node("fix", fixId, sceneId, { ...input, attempt, kind }),
      node("check", newCheck, sceneId, { ...input, attempt: attempt + 1, afterFix: kind }),
    ],
    removeEdges: [[oldCheck, ids.render(sceneId, version)]],
    addEdges: [[oldCheck, fixId], [fixId, newCheck], [newCheck, ids.render(sceneId, version)]],
  };
}

/** Parses a step id back into its parts (for the progress view). */
export function parseStepId(nodeId: string): { route: string; sceneId?: string; version?: number; n?: number; round?: number } {
  const m = /^(\w+)\.(s\d+[a-c]?)\.v(\d+)(?:\.(\d+))?$/.exec(nodeId);
  if (m) return { route: m[1]!, sceneId: m[2], version: Number(m[3]), n: m[4] ? Number(m[4]) : undefined };
  const r = /^(assemble|qafinal|deliver)\.r(\d+)$/.exec(nodeId);
  if (r) return { route: r[1]!, round: Number(r[2]) };
  const sup = /^supervise\.(s\d+[a-c]?)\.(\d+)$/.exec(nodeId);
  if (sup) return { route: "supervise", sceneId: sup[1], n: Number(sup[2]) };
  const top = /^(\w+)\.(\d+)$/.exec(nodeId);
  if (top) return { route: top[1]!, n: Number(top[2]) };
  return { route: nodeId };
}
