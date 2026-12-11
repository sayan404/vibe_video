import { generateJson } from "../../llm/claude.js";
import { languageInstruction } from "../../voice/language.js";
import { getRunWithNodes, type ClaimedNode, type GraphPatch, type NodeRow } from "../../orchestrator/store.js";
import { sceneChain, type BuildMode } from "../compiler.js";
import { budgetLeftUsd, fillPrompt, inStep, loadRunContext } from "../context.js";
import {
  addSceneHistory, bumpSupervisorCalls, insertSceneVersion, latestVersion, listSceneRows, liveScenes, updateScene,
  type SceneRow,
} from "../db.js";
import {
  allowedActions, defaultPatch, LIMITS, plannedSeconds, validatePatch,
  type PatchContext, type SceneState, type SupervisorTrigger,
} from "../guardrails.js";
import { estimateStepUsd, routeCatalog } from "../registry.js";
import {
  SCENE_ROUTES, SupervisorPatchSchema, TEMPLATE_TYPES,
  type PatchAction, type PlannedComponent, type SceneRoute, type SceneSpec, type SupervisorPatch,
} from "../schemas.js";

const OPEN = new Set(["idle", "pending", "ready", "failed"]);

function triggerFor(failedNode: string): SupervisorTrigger {
  const route = failedNode.split(".")[0];
  if (route === "check" || route === "fix" || route === "build") return "check_failed";
  if (route === "render" || route === "degrade") return "render_failed";
  if (route === "qa") return "qa_major";
  return "node_failed";
}

function tried(rows: SceneRow[]): PatchAction["type"][] {
  return rows
    .flatMap((r) => r.history)
    .filter((h) => h.kind === "patch")
    .map((h) => h.summary.split(":")[0] as PatchAction["type"]);
}

/** "StepEquation {...}" lines of a reroute's `changes` -> template components. */
export function componentsFromChanges(changes: string): PlannedComponent[] {
  const out: PlannedComponent[] = [];
  const re = new RegExp(`\\b(${TEMPLATE_TYPES.join("|")})\\b[^{\\n]{0,20}\\{`, "g");
  for (const m of changes.matchAll(re)) {
    const start = m.index! + m[0].length - 1;
    const json = balancedObject(changes, start);
    if (!json) continue;
    try {
      JSON.parse(json);
      out.push({ type: m[1] as PlannedComponent["type"], argsJson: json });
    } catch {
      // not JSON: ignored
    }
  }
  return out.slice(0, 2);
}

/** The {...} starting at `start`, with nested braces and JSON strings respected. */
function balancedObject(s: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

function textBlock(narration: string): PlannedComponent {
  const first = narration.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ").slice(0, 220);
  return { type: "TextBlock", argsJson: JSON.stringify({ text: first }) };
}

export async function superviseStep(n: ClaimedNode): Promise<GraphPatch> {
  const { runId } = n;
  const ctx = await loadRunContext(runId);
  const sceneId = String(n.input.sceneId);
  const failedNode = String(n.input.failedNode ?? "");
  const trigger = triggerFor(failedNode);
  const current = await latestVersion(runId, sceneId);
  if (!current) throw new Error(`Scene ${sceneId} not found.`);

  const { nodes } = await getRunWithNodes(runId);
  if (trigger === "render_failed" && failedNode.startsWith("degrade.") || current.patches > LIMITS.maxPatchesPerScene) {
    // Even the fallback failed: leave the scene out rather than loop.
    const outstanding = nodes
      .filter((x) => x.scene_id === sceneId && OPEN.has(x.status) && x.route !== "supervise")
      .map((x) => x.node_id);
    await updateScene(runId, sceneId, current.version, { status: "failed", note: "Left out: even the fallback failed." });
    await addSceneHistory(runId, sceneId, current.version, {
      step: n.nodeId, kind: "degraded", summary: "Left out of the video: the fallback could not be rendered",
    });
    return { supersede: outstanding, events: [{ kind: "scene_dropped", nodeId: n.nodeId, data: { scene: sceneId } }] };
  }
  const allRows = await listSceneRows(runId);
  const live = await liveScenes(runId);
  const sceneRows = allRows.filter((r) => r.scene_id === sceneId);

  const states = new Map<string, SceneState>();
  for (const s of live) {
    const rows = allRows.filter((r) => r.scene_id === s.scene_id);
    states.set(s.scene_id, {
      sceneId: s.scene_id, route: s.route, narration: s.spec.narration, patches: s.patches,
      tried: tried(rows), isSplitPart: /[a-c]$/.test(s.scene_id), hasRenderedClip: rows.some((r) => r.clip_path),
    });
  }
  const optionalNodes = new Set(nodes.filter((x) => x.optional && (x.status === "pending" || x.status === "ready")).map((x) => x.node_id));
  const pctx: PatchContext = {
    trigger,
    scenes: states,
    supervisorCalls: ctx.supervisorCalls,
    budgetLeftUsd: await budgetLeftUsd(runId),
    videoSeconds: live.reduce((t, s) => t + (s.seconds ?? plannedSeconds(s.spec.narration)), 0),
    maxVideoSeconds: Math.min(LIMITS.maxVideoSeconds, ctx.input.seconds * LIMITS.overLength),
    optionalNodes,
    activeNodes: nodes.filter((x) => ["pending", "ready", "running"].includes(x.status)).length,
  };

  const event = [
    `Trigger: ${trigger} (step ${failedNode})`,
    `Error: ${String(n.input.error ?? "").slice(0, 2500)}`,
  ].join("\n");

  let decision: SupervisorPatch | null = null;
  let violations: string[] = [];
  const canAsk = ctx.supervisorCalls < LIMITS.maxSupervisorCalls && pctx.budgetLeftUsd >= estimateStepUsd("supervise");
  if (canAsk) {
    await bumpSupervisorCalls(runId);
    const history = sceneRows
      .flatMap((r) => r.history)
      .slice(-14)
      .map((h) => `- v${h.version} ${h.step} [${h.kind}] ${h.summary}`)
      .join("\n");
    const base = fillPrompt("supervisor", {
      event,
      sceneId,
      route: current.route,
      version: current.version,
      title: current.spec.title,
      goal: current.spec.goal,
      narration: current.spec.narration,
      visual: current.spec.visual,
      components: current.spec.components.map((c) => `${c.type} ${c.argsJson}`).join("; ") || "none",
      history: history || "(nothing recorded)",
      outline: live.map((s) => `${s.scene_id} (${s.route}, ${s.status}) ${s.spec.title}`).join("; "),
      videoSeconds: Math.round(pctx.videoSeconds),
      maxSeconds: Math.round(pctx.maxVideoSeconds),
      budgetLeft: pctx.budgetLeftUsd.toFixed(2),
      patches: current.patches,
      maxPatches: LIMITS.maxPatchesPerScene,
      routes: routeCatalog(),
      languageRule: languageInstruction(ctx.language) || "Narration in plain spoken English.",
      allowed: current.patches >= LIMITS.maxPatchesPerScene ? "accept_degraded" : allowedActions(trigger).join(", "),
    });
    for (let attempt = 1; attempt <= 2 && !decision; attempt++) {
      const prompt = base + (violations.length
        ? `\n\nYOUR PREVIOUS ANSWER WAS REJECTED:\n${violations.map((v) => `- ${v}`).join("\n")}\nAnswer again.`
        : "");
      const proposal = await inStep(n, () =>
        generateJson({ task: "supervisor", schema: SupervisorPatchSchema, prompt, maxTokens: 4000, label: `supervisor-${attempt}` })
      );
      violations = [
        ...proposal.actions
          .filter((a) => a.type !== "skip_node" && a.scene !== sceneId)
          .map((a) => `${a.type} on ${a.scene}: act only on scene ${sceneId}.`),
        ...validatePatch(proposal, pctx),
      ];
      if (violations.length === 0) decision = proposal;
    }
  }
  decision ??= defaultPatch([sceneId], canAsk
    ? `The supervisor's answers were invalid (${violations.slice(0, 2).join(" ")}); keeping what works.`
    : "Supervisor limit or budget reached; keeping what works.");

  return await compileDecision(runId, n.nodeId, decision, current, sceneRows, nodes);
}

function latestAssemble(nodes: NodeRow[]): string {
  const open = nodes
    .filter((x) => x.route === "assemble" && x.status !== "succeeded" && x.status !== "superseded" && x.status !== "cancelled")
    .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
  if (!open[0]) throw new Error("No assemble step to rebuild the scene for.");
  return open[0].node_id;
}

/** Turns the decision into scene versions and steps (code decides every id and edge). */
export async function compileDecision(
  runId: string, superviseId: string, decision: SupervisorPatch, current: SceneRow, sceneRows: SceneRow[], nodes: NodeRow[]
): Promise<GraphPatch> {
  const sceneId = current.scene_id;
  const assembleId = latestAssemble(nodes);
  const outstanding = nodes
    .filter((x) => x.scene_id === sceneId && OPEN.has(x.status) && x.route !== "supervise" && x.node_id !== superviseId)
    .map((x) => x.node_id);
  const patch: GraphPatch & { addNodes: NonNullable<GraphPatch["addNodes"]>; addEdges: NonNullable<GraphPatch["addEdges"]> } = {
    addNodes: [], addEdges: [], supersede: [], skip: [],
    events: [{ kind: "supervisor_decision", nodeId: superviseId, data: { scene: sceneId, ...decision } }],
  };
  const nv = current.version + 1;
  const spec = current.spec;

  for (const a of decision.actions) {
    if (a.type === "skip_node") {
      patch.skip!.push(a.scene);
      continue;
    }
    await addSceneHistory(runId, sceneId, current.version, {
      step: superviseId, kind: "patch", summary: `${a.type}: ${decision.reason}`,
    });
    patch.supersede!.push(...outstanding);

    if (a.type === "accept_degraded") {
      if (current.clip_path) {
        await updateScene(runId, sceneId, current.version, { status: "degraded", note: decision.reason });
        continue;
      }
      const withClip = [...sceneRows].reverse().find((r) => r.clip_path);
      await insertSceneVersion({
        runId, sceneId, version: nv, position: current.position, route: current.route, spec,
        seconds: (withClip ?? current).seconds, audioPath: (withClip ?? current).audio_path,
        audioSeconds: (withClip ?? current).audio_seconds, narrationBeats: (withClip ?? current).narration_beats,
        voiceSource: (withClip ?? current).voice_source, patches: current.patches + 1, note: decision.reason,
        clipPath: withClip?.clip_path ?? null, clipSeconds: withClip?.clip_seconds ?? null,
        codePath: withClip?.code_path ?? null, cleanCodePath: withClip?.clean_code_path ?? null,
      });
      await updateScene(runId, sceneId, current.version, { status: "superseded" });
      if (withClip) {
        await updateScene(runId, sceneId, nv, { status: "degraded", thumb_path: withClip.thumb_path, timeline: withClip.timeline });
      } else {
        const c = sceneChain({ sceneId, version: nv, mode: "degrade", narrate: false, qa: false, assembleId });
        patch.addNodes.push(...c.addNodes);
        patch.addEdges.push(...c.addEdges);
      }
      continue;
    }

    if (a.type === "split_scene") {
      await updateScene(runId, sceneId, current.version, { status: "removed", note: decision.reason });
      for (const [i, part] of a.into.slice(0, LIMITS.maxSplit).entries()) {
        const partId = `${sceneId}${"abc"[i]}`;
        const route: SceneRoute = part.route === "scene.template" ? "scene.custom" : part.route;
        const partSpec: SceneSpec = {
          id: partId, title: part.title, goal: part.goal, route, narration: part.narration, visual: part.visual,
          components: [], caption: "", startState: i === 0 ? spec.startState : "", endState: i === a.into.length - 1 ? spec.endState : "",
          qa: "full",
        };
        await insertSceneVersion({
          runId, sceneId: partId, version: 1, position: current.position + (i + 1) * 0.001, route, spec: partSpec,
          patches: current.patches + 1, note: `Part ${i + 1} of a split of ${sceneId}.`,
        });
        const c = sceneChain({ sceneId: partId, version: 1, mode: "write", narrate: true, qa: true, assembleId });
        patch.addNodes.push(...c.addNodes);
        patch.addEdges.push(...c.addEdges);
      }
      continue;
    }

    // reroute / simplify / escalate_fix / renarrate: a new version of the same scene.
    let route: SceneRoute = current.route;
    let components = spec.components;
    let narration = spec.narration;
    let mode: BuildMode = "write";
    let narrate = false;
    let note = current.note ?? "";
    if (a.type === "reroute_scene") {
      route = (SCENE_ROUTES as readonly string[]).includes(a.route) ? (a.route as SceneRoute) : "scene.template";
      if (route === "scene.template") {
        components = componentsFromChanges(a.changes);
        if (components.length === 0) components = [textBlock(spec.narration)];
        mode = "template";
      } else {
        note = a.changes;
      }
    } else if (a.type === "simplify_scene") {
      mode = route === "scene.template" ? "template" : "write";
      note = `Simplify: ${a.changes}`;
    } else if (a.type === "escalate_fix") {
      mode = "expert";
    } else if (a.type === "renarrate_scene") {
      narration = a.narration;
      narrate = true;
      mode = route === "scene.template" ? "template" : current.clean_code_path ? "retime" : "write";
    }
    await insertSceneVersion({
      runId, sceneId, version: nv, position: current.position, route,
      spec: { ...spec, route, components, narration },
      seconds: narrate ? null : current.seconds, audioPath: narrate ? null : current.audio_path,
      audioSeconds: narrate ? null : current.audio_seconds, narrationBeats: narrate ? null : current.narration_beats,
      voiceSource: narrate ? null : current.voice_source, patches: current.patches + 1, note: note || null,
    });
    await updateScene(runId, sceneId, current.version, { status: "superseded" });
    const c = sceneChain({ sceneId, version: nv, mode, narrate, qa: spec.qa !== "none", assembleId });
    patch.addNodes.push(...c.addNodes);
    patch.addEdges.push(...c.addEdges);
  }
  patch.supersede = [...new Set(patch.supersede)];
  return patch;
}
