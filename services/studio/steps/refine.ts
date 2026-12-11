import { generateJson } from "../../llm/claude.js";
import { languageInstruction, spokenLanguage } from "../../voice/language.js";
import type { ClaimedNode, GraphPatch } from "../../orchestrator/store.js";
import { compileBuild, type BuildSceneRef } from "../compiler.js";
import { enforceBudget, fillPrompt, inStep, loadRunContext } from "../context.js";
import { getPlan, insertSceneVersion, latestVersion, liveScenes, updateScene } from "../db.js";
import { SCENE_ROUTE_DEFS } from "../registry.js";
import { RefinePlanSchema, SCENE_ROUTES, type RefineEdit, type SceneRoute, type SceneSpec } from "../schemas.js";

function textBlockFor(narration: string) {
  return [{ type: "TextBlock" as const, argsJson: JSON.stringify({ text: narration.slice(0, 220) }) }];
}

function routeOr(route: string, fallback: SceneRoute): SceneRoute {
  return (SCENE_ROUTES as readonly string[]).includes(route) ? (route as SceneRoute) : fallback;
}

/**
 * After delivery: turns a change request into scene edits. Only edited, inserted or
 * removed scenes change; every other scene's clip is reused, then the video is
 * joined again (a new delivery round).
 */
export async function refineStep(n: ClaimedNode): Promise<GraphPatch> {
  const { runId } = n;
  const ctx = await loadRunContext(runId);
  const round = Number(n.input.round);
  const request = String(n.input.request ?? "");
  await enforceBudget(runId, "refine");

  const live = await liveScenes(runId);
  const outline = live
    .map((s) => `[${s.scene_id}] (${s.route}) ${s.spec.title}\n  goal: ${s.spec.goal}\n  narration: ${s.spec.narration}\n  visual: ${s.spec.visual}`)
    .join("\n");
  const result = await inStep(n, () =>
    generateJson({
      task: "planedit",
      schema: RefinePlanSchema,
      prompt: fillPrompt("refine", {
        outline, request, routes: SCENE_ROUTES.join(", "), language: spokenLanguage(ctx.language),
        languageRule: languageInstruction(ctx.language),
      }),
      maxTokens: 6000,
    })
  );
  const ids = new Set(live.map((s) => s.scene_id));
  const edits = result.edits.filter((e) => ids.has(e.scene));
  if (edits.length === 0) {
    return { stage: "COMPLETED", events: [{ kind: "refine_noop", nodeId: n.nodeId, data: { summary: result.summary } }] };
  }

  const refs: BuildSceneRef[] = [];
  let nextNumber = Math.max(...live.map((s) => Number(/^s(\d+)/.exec(s.scene_id)?.[1] ?? 0))) + 1;
  for (const e of edits) {
    const cur = await latestVersion(runId, e.scene);
    if (!cur) continue;
    if (e.type === "remove") {
      await updateScene(runId, e.scene, cur.version, { status: "removed", note: result.summary });
      continue;
    }
    if (e.type === "edit") {
      const route = routeOr(e.route, cur.route);
      const narration = e.narration.trim() || cur.spec.narration;
      const spec: SceneSpec = {
        ...cur.spec,
        title: e.title.trim() || cur.spec.title,
        goal: e.goal.trim() || cur.spec.goal,
        visual: e.visual.trim() || cur.spec.visual,
        narration,
        route,
        components: route === "scene.template" && cur.spec.components.length === 0 ? textBlockFor(narration) : cur.spec.components,
      };
      const renarrate = narration !== cur.spec.narration;
      const version = cur.version + 1;
      await insertSceneVersion({
        runId, sceneId: e.scene, version, position: cur.position, route, spec, patches: cur.patches,
        seconds: renarrate ? null : cur.seconds, audioPath: renarrate ? null : cur.audio_path,
        audioSeconds: renarrate ? null : cur.audio_seconds, narrationBeats: renarrate ? null : cur.narration_beats,
        voiceSource: renarrate ? null : cur.voice_source, note: noteFor(e),
      });
      await updateScene(runId, e.scene, cur.version, { status: "superseded" });
      refs.push({ sceneId: e.scene, version, mode: modeFor(route), qa: spec.qa !== "none", narrate: renarrate });
      continue;
    }
    // insert_after
    const after = live.findIndex((s) => s.scene_id === e.scene);
    const nextPos = live[after + 1]?.position ?? cur.position + 2;
    const sceneId = `s${nextNumber++}`;
    const route = routeOr(e.route, "scene.custom");
    const narration = e.narration.trim();
    if (!narration) continue;
    const spec: SceneSpec = {
      id: sceneId, title: e.title || "New scene", goal: e.goal || e.title, route, narration, visual: e.visual,
      components: route === "scene.template" ? textBlockFor(narration) : [], caption: "", startState: "", endState: "", qa: "full",
    };
    await insertSceneVersion({
      runId, sceneId, version: 1, position: (cur.position + nextPos) / 2, route, spec, note: noteFor(e),
    });
    refs.push({ sceneId, version: 1, mode: modeFor(route), qa: true, narrate: true });
  }
  const plan = await getPlan(runId, ctx.planVersion);
  return {
    ...compileBuild(refs, round, plan?.plan.qaFinal ?? false),
    stage: "BUILDING",
    events: [{ kind: "refine_planned", nodeId: n.nodeId, data: { summary: result.summary, edits } }],
  };
}

function modeFor(route: SceneRoute): "template" | "write" {
  return SCENE_ROUTE_DEFS[route].aiCode ? "write" : "template";
}

function noteFor(e: RefineEdit): string | null {
  return e.notes.trim() ? `Requested change: ${e.notes.trim()}` : null;
}
