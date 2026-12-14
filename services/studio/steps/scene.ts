import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { generateJson, generateText, type ClaudeTask } from "../../llm/claude.js";
import { sceneKnowledge } from "../../knowledge/index.js";
import type { ClaimedNode, GraphPatch } from "../../orchestrator/store.js";
import { assessProbe, formatForRepair, frameMarkerErrors } from "../../pipeline/quality.js";
import { finalRenderQuality, runManimProbe, runManimRenderExecutor } from "../../pipeline/render.js";
import { frameSecondsFor } from "../../pipeline/timing.js";
import { framesAt, grabFrame, probeDurationSeconds } from "../../utils/videoFrames.js";
import { fixAndRecheck } from "../compiler.js";
import {
  enforceBudget, estimateFits, extractPython, fillPrompt, findFile, inStep, loadRunContext, muxSceneAudio,
  numbered, type RunContext,
} from "../context.js";
import {
  addSceneHistory, findFixes, getPlan, getSceneVersion, liveScenes, listSceneRows, recordFix, updateScene,
  type SceneRow,
} from "../db.js";
import { LIMITS } from "../guardrails.js";
import { ensureDir, runDirOf, sceneClassName, sceneDirOf, slash } from "../paths.js";
import { beatsText, synthesizeNarration } from "../../voice/narration.js";
import { SCENE_ROUTE_DEFS } from "../registry.js";
import { QaVerdictSchema } from "../schemas.js";
import { templateScript, templateSpec, titleCardScript } from "../templateScript.js";

interface SceneRef {
  sceneId: string;
  version: number;
}

function ref(n: ClaimedNode): SceneRef {
  return { sceneId: String(n.input.sceneId), version: Number(n.input.version) };
}

async function sceneOf(n: ClaimedNode): Promise<{ r: SceneRef; scene: SceneRow; dir: string }> {
  const r = ref(n);
  const scene = await getSceneVersion(n.runId, r.sceneId, r.version);
  const dir = await ensureDir(sceneDirOf(n.runId, r.sceneId, r.version));
  return { r, scene, dir };
}

function sceneSeconds(scene: SceneRow): number {
  return scene.seconds ?? frameSecondsFor(scene.spec.narration);
}

// ---- narrate --------------------------------------------------------------------------

function voiceEnabled(ctx: RunContext): boolean {
  return ctx.input.voice && process.env.VV_TTS !== "off";
}

/** Speaks the scene's narration; the audio's real length sets the scene's duration. */
export async function narrateStep(n: ClaimedNode): Promise<void> {
  const ctx = await loadRunContext(n.runId);
  const { r, scene, dir } = await sceneOf(n);
  if (!voiceEnabled(ctx)) {
    await updateScene(n.runId, r.sceneId, r.version, {
      seconds: frameSecondsFor(scene.spec.narration), audio_path: null, audio_seconds: null,
      narration_beats: null, voice_source: null,
    });
    return;
  }
  await enforceBudget(n.runId, "narrate");
  // Sentence by sentence: the timing of each sentence drives captions and animation beats.
  const audio = await inStep(n, () =>
    synthesizeNarration(n.runId, scene.spec.narration, ctx.language, dir, runDirOf(n.runId))
  );
  await updateScene(n.runId, r.sceneId, r.version, {
    seconds: secondsForAudio(audio.seconds), audio_path: slash(audio.path), audio_seconds: audio.seconds,
    narration_beats: audio.beats, voice_source: "tts",
  });
}

/** Scene length for narration audio: a short breath after it and room for the fade out. */
export function secondsForAudio(audioSeconds: number): number {
  return Math.max(3, Math.round((audioSeconds + 1.0) * 10) / 10);
}

/** The sentence timing block of the scene prompt (only when there is more than one sentence). */
function beatsBlock(scene: SceneRow): string {
  const beats = scene.narration_beats;
  if (!beats || beats.length < 2) return "";
  return [
    "- When each sentence is spoken (seconds from the scene start). Show what a sentence is about as it",
    "  starts: self.wait_until(t) waits until t seconds into the frame (does nothing if already past).",
    beatsText(beats),
  ].join("\n");
}

// ---- build ----------------------------------------------------------------------------

/** Text shared by every scene call of a run (cached prompt prefix): the plan's outline. */
async function runPrefix(ctx: RunContext): Promise<string> {
  const plan = await getPlan(ctx.runId, ctx.planVersion);
  const scenes = await liveScenes(ctx.runId);
  const outline = scenes.map((s, i) => `${i + 1}. [${s.scene_id}] ${s.spec.title}: ${s.spec.goal}`).join("\n");
  return [
    "VIDEO YOU ARE BUILDING (scene by scene)",
    ctx.curriculumText,
    `Title: ${plan?.plan.title ?? ctx.brief?.title ?? ""}`,
    `Summary: ${plan?.plan.summary ?? ""}`,
    `Visual style shared by all scenes: ${plan?.plan.style ?? "consistent colours per quantity"}`,
    `Scenes:\n${outline}`,
  ].join("\n");
}

async function neighbours(runId: string, sceneId: string): Promise<{ prev: SceneRow | null; next: SceneRow | null; index: number; total: number }> {
  const scenes = await liveScenes(runId);
  const i = scenes.findIndex((s) => s.scene_id === sceneId);
  return { prev: scenes[i - 1] ?? null, next: scenes[i + 1] ?? null, index: i, total: scenes.length };
}

function setDuration(code: string, seconds: number): string {
  return code
    .replace(/begin_frame\(\s*1\s*,\s*[\d.]+\s*\)/, `begin_frame(1, ${seconds})`)
    .replace(/("seconds":\s*)[\d.]+/, `$1${seconds}`);
}

async function previousRow(runId: string, sceneId: string, version: number): Promise<SceneRow | null> {
  const rows = (await listSceneRows(runId)).filter((s) => s.scene_id === sceneId && s.version < version);
  return rows.sort((a, b) => b.version - a.version)[0] ?? null;
}

/** Problems from a scene version's last check (or last failure in its history). */
async function lastProblems(row: SceneRow, dir: string): Promise<string[]> {
  const files = (await readdir(dir).catch(() => [])).filter((f) => /^check\.\d+\.json$/.test(f)).sort(
    (a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1])
  );
  const last = files.at(-1);
  if (last) {
    const a = JSON.parse(await readFile(path.join(dir, last), "utf-8")) as { errors: string[]; problems: string[] };
    if (a.errors.length || a.problems.length) return [...a.errors, ...a.problems];
  }
  const errors = row.history.filter((h) => h.kind === "error").map((h) => h.summary);
  return errors.slice(-2);
}

export async function buildStep(n: ClaimedNode): Promise<void> {
  const ctx = await loadRunContext(n.runId);
  const { r, scene, dir } = await sceneOf(n);
  const mode = String(n.input.mode ?? "write");
  const seconds = sceneSeconds(scene);
  const out = path.join(dir, "scene.py");
  const spec = scene.spec;
  const className = sceneClassName(r.sceneId);

  if (mode === "template") {
    const code = templateScript(r.sceneId, templateSpec({
      title: spec.title, seconds, components: spec.components, caption: spec.caption, fallbackText: spec.narration,
    }));
    await writeFile(out, code, "utf-8");
  } else if (mode === "retime") {
    const prev = await previousRow(n.runId, r.sceneId, r.version);
    const source = prev?.clean_code_path ?? prev?.code_path;
    if (!source) throw new Error(`No earlier code to retime for ${r.sceneId}.`);
    await writeFile(out, setDuration(await readFile(source, "utf-8"), seconds), "utf-8");
  } else if (mode === "expert") {
    await enforceBudget(n.runId, "build", "expert");
    const prev = await previousRow(n.runId, r.sceneId, r.version);
    const source = prev?.code_path;
    if (!prev || !source) throw new Error(`No earlier attempt to repair for ${r.sceneId}.`);
    const problems = await lastProblems(prev, sceneDirOf(n.runId, r.sceneId, prev.version));
    const code = await runFix(n, ctx, scene, setDuration(await readFile(source, "utf-8"), seconds), problems, "fix_expert", "");
    await writeFile(out, code, "utf-8");
  } else {
    await enforceBudget(n.runId, "build");
    const def = SCENE_ROUTE_DEFS[scene.route];
    const nb = await neighbours(n.runId, r.sceneId);
    const prompt = fillPrompt("scene", {
      sceneId: r.sceneId,
      position: `scene ${nb.index + 1} of ${nb.total}`,
      route: scene.route,
      className,
      baseClass: def.base === "TemplateScene" ? "VVScene" : def.base,
      title: spec.title,
      seconds,
      goal: spec.goal,
      narration: spec.narration,
      visual: spec.visual,
      components: spec.components.length
        ? spec.components.map((c) => `${c.type} ${c.argsJson}`).join("; ")
        : "none (draw it yourself)",
      caption: spec.caption || "none",
      startState: spec.startState || "empty screen",
      endState: spec.endState || "anything (it fades out)",
      prevEnd: nb.prev?.spec.endState || "nothing (this is the first scene)",
      nextStart: nb.next?.spec.startState || "nothing",
      beats: beatsBlock(scene),
      extra: scene.note ? `\nREBUILD NOTES (follow these): ${scene.note}` : "",
    });
    const text = await inStep(n, async () =>
      generateText({ task: "scene", cachedSystem: sceneKnowledge(), cachedPrefix: await runPrefix(ctx), prompt, maxTokens: 12000 })
    );
    await writeFile(out, extractPython(text), "utf-8");
  }
  await updateScene(n.runId, r.sceneId, r.version, { code_path: slash(out), status: "building" });
}

// ---- check (lint + dry run) -----------------------------------------------------------

/** Error identity for fix memory: the first error with numbers and names blurred. */
export function errorSignature(error: string): string {
  const first = error.split("\n")[0] ?? error;
  return first
    .replace(/^(Lint error|Runtime error|Frame contract error),?\s*/i, (m) => `${m.split(/[ ,]/)[0]!.toLowerCase()}:`)
    .replace(/line \d+:\s*/g, "")
    .replace(/'[^']{1,60}'/g, "'_'")
    .replace(/"[^"]{1,60}"/g, '"_"')
    .replace(/\d+(\.\d+)?/g, "N")
    .trim()
    .slice(0, 160);
}

function errorClassOf(error: string): string {
  return /(\w+Error|\w+Exception)/.exec(error)?.[1] ?? (error.startsWith("Lint") ? "Lint" : "Other");
}

export async function checkStep(n: ClaimedNode): Promise<GraphPatch | void> {
  const { r, scene, dir } = await sceneOf(n);
  const attempt = Number(n.input.attempt ?? 1);
  const afterFix = n.input.afterFix as "error" | "quality" | undefined;
  if (!scene.code_path) throw new Error(`Scene ${r.sceneId} v${r.version} has no code to check.`);

  const probe = await runManimProbe({
    scriptPath: scene.code_path,
    mediaDir: path.join(dir, "media"),
    workDir: dir,
    sceneName: sceneClassName(r.sceneId),
  });
  const verdict = assessProbe(probe);
  // The renderer needs '# Frame N:' markers; the probe doesn't, so check them here.
  verdict.errors.push(...frameMarkerErrors(await readFile(scene.code_path, "utf-8")));
  await writeFile(path.join(dir, `check.${attempt}.json`), JSON.stringify({ ...verdict, timeline: probe.timeline }, null, 2), "utf-8");
  const aiCode = SCENE_ROUTE_DEFS[scene.route].aiCode;

  if (verdict.errors.length > 0) {
    await addSceneHistory(n.runId, r.sceneId, r.version, {
      step: n.nodeId, kind: "error", summary: formatForRepair(verdict.errors).slice(0, 600),
    });
    if (afterFix === "quality" && scene.clean_code_path) {
      // The quality fix broke a script that worked: render the working one.
      await updateScene(n.runId, r.sceneId, r.version, { code_path: scene.clean_code_path, pending_fix: null });
      return;
    }
    if (attempt === 1 && aiCode) {
      const signature = errorSignature(verdict.errors[0]!);
      await updateScene(n.runId, r.sceneId, r.version, {
        pending_fix: { signature, errorClass: errorClassOf(verdict.errors[0]!), error: verdict.errors[0]!.slice(0, 1000) },
      });
      return fixAndRecheck(r.sceneId, r.version, attempt, "error");
    }
    throw new Error(`Scene ${r.sceneId} still fails its checks:\n${formatForRepair(verdict.errors).slice(0, 3000)}`);
  }

  // Clean: remember what fixed the last error, for future runs.
  if (scene.pending_fix) {
    const change = await fixSummary(dir, attempt - 1);
    await recordFix(scene.pending_fix.signature, scene.pending_fix.errorClass, change);
    await updateScene(n.runId, r.sceneId, r.version, { pending_fix: null });
  }
  await updateScene(n.runId, r.sceneId, r.version, { clean_code_path: scene.code_path, timeline: probe.timeline });

  if (verdict.problems.length > 0 && attempt === 1 && aiCode) {
    await addSceneHistory(n.runId, r.sceneId, r.version, {
      step: n.nodeId, kind: "quality", summary: formatForRepair(verdict.problems).slice(0, 600),
    });
    return fixAndRecheck(r.sceneId, r.version, attempt, "quality");
  }
}

async function fixSummary(dir: string, fixAttempt: number): Promise<string> {
  return await readFile(path.join(dir, `fix.${fixAttempt}.md`), "utf-8").catch(() => "");
}

// ---- fix ------------------------------------------------------------------------------

async function runFix(
  n: ClaimedNode, ctx: RunContext, scene: SceneRow, code: string, problems: string[], task: ClaudeTask, memory: string
): Promise<string> {
  const def = SCENE_ROUTE_DEFS[scene.route];
  const prompt = fillPrompt("fix", {
    sceneId: scene.scene_id,
    title: scene.spec.title,
    route: scene.route,
    className: sceneClassName(scene.scene_id),
    baseClass: def.base === "TemplateScene" ? "VVScene" : def.base,
    seconds: sceneSeconds(scene),
    goal: scene.spec.goal,
    narration: scene.spec.narration,
    visual: scene.spec.visual,
    problems: formatForRepair(problems).slice(0, 6000),
    memory,
    code: numbered(code),
  });
  const text = await inStep(n, async () =>
    generateText({ task, cachedSystem: sceneKnowledge(), cachedPrefix: await runPrefix(ctx), prompt, maxTokens: 12000 })
  );
  return extractPython(text);
}

export async function fixStep(n: ClaimedNode): Promise<void> {
  const ctx = await loadRunContext(n.runId);
  const { r, scene, dir } = await sceneOf(n);
  const attempt = Number(n.input.attempt ?? 1);
  const kind = String(n.input.kind ?? "error");
  await enforceBudget(n.runId, "fix");
  if (!scene.code_path) throw new Error(`Scene ${r.sceneId} has no code to fix.`);
  const check = JSON.parse(await readFile(path.join(dir, `check.${attempt}.json`), "utf-8")) as { errors: string[]; problems: string[] };
  const problems = kind === "error" ? check.errors : check.problems;

  let memory = "";
  if (kind === "error" && scene.pending_fix) {
    const past = await findFixes(scene.pending_fix.signature, 3);
    if (past.length) {
      memory = `\nFIXES THAT WORKED FOR SIMILAR ERRORS BEFORE\n${past.map((p) => `- ${p.signature}\n  fix: ${p.change}`).join("\n")}\n`;
    }
  }
  const before = await readFile(scene.code_path, "utf-8");
  const fixed = await runFix(n, ctx, scene, before, problems, "fix", memory);
  const out = path.join(dir, `scene.fix${attempt}.py`);
  await writeFile(out, fixed, "utf-8");
  // A short description of the change, for fix memory (the diff's changed lines).
  const oldLines = new Set(before.split("\n").map((l) => l.trim()));
  const added = fixed.split("\n").map((l) => l.trim()).filter((l) => l && !oldLines.has(l)).slice(0, 8);
  await writeFile(path.join(dir, `fix.${attempt}.md`), added.join("\n"), "utf-8");
  await updateScene(n.runId, r.sceneId, r.version, { code_path: slash(out) });
  await addSceneHistory(n.runId, r.sceneId, r.version, {
    step: n.nodeId, kind: "fixed", summary: `${kind} fix: ${added.slice(0, 3).join(" | ")}`.slice(0, 600),
  });
}

// ---- render ---------------------------------------------------------------------------

async function renderClip(n: ClaimedNode, scene: SceneRow, dir: string, codePath: string): Promise<{
  clip: string; seconds: number; timeline: unknown;
}> {
  const mediaDir = path.join(dir, "media");
  const className = sceneClassName(scene.scene_id);
  const meta = await runManimRenderExecutor(
    { scriptPath: codePath, sceneName: className, quality: finalRenderQuality(), mediaDir, workDir: dir },
    { retries: 0, timeoutMs: 20 * 60 * 1000 }
  );
  const silent = await findFile(path.join(mediaDir, "videos"), `${className}.mp4`);
  if (!silent) throw new Error(`Render finished but ${className}.mp4 was not found.`);
  const clip = path.join(dir, "clip.mp4");
  await muxSceneAudio(n.runId, silent, scene.audio_path, clip);
  return { clip: slash(clip), seconds: await probeDurationSeconds(clip), timeline: meta.timeline ?? null };
}

async function thumbnail(clip: string, seconds: number, dir: string): Promise<string> {
  const jpeg = await grabFrame(clip, Math.max(0.2, seconds * 0.6), 480);
  const p = path.join(dir, "thumb.jpg");
  await writeFile(p, Buffer.from(jpeg, "base64"));
  return slash(p);
}

export async function renderStep(n: ClaimedNode): Promise<void> {
  const { r, scene, dir } = await sceneOf(n);
  const code = scene.clean_code_path ?? scene.code_path;
  if (!code) throw new Error(`Scene ${r.sceneId} has no checked code to render.`);
  const out = await renderClip(n, scene, dir, code);
  await updateScene(n.runId, r.sceneId, r.version, {
    clip_path: out.clip, clip_seconds: out.seconds, timeline: out.timeline,
    thumb_path: await thumbnail(out.clip, out.seconds, dir), status: "ready",
  });
  await addSceneHistory(n.runId, r.sceneId, r.version, {
    step: n.nodeId, kind: "rendered", summary: `Rendered ${out.seconds.toFixed(1)} s`,
  });
}

// ---- qa -------------------------------------------------------------------------------

export async function qaStep(n: ClaimedNode): Promise<void> {
  const ctx = await loadRunContext(n.runId);
  const { r, scene } = await sceneOf(n);
  if (!scene.clip_path || !scene.clip_seconds) throw new Error(`Scene ${r.sceneId} has no clip to check.`);
  if (!(await estimateFits(n.runId, "qa"))) {
    await addSceneHistory(n.runId, r.sceneId, r.version, { step: n.nodeId, kind: "note", summary: "Visual check skipped: budget" });
    return;
  }
  const len = scene.clip_seconds;
  const images = await framesAt(scene.clip_path, [
    { seconds: len * 0.5, label: `[Frame at ${(len * 0.5).toFixed(1)} s, middle of the scene]` },
    { seconds: Math.max(0, len - 0.9), label: `[Frame at ${(len - 0.9).toFixed(1)} s, end of the scene before it fades]` },
  ]);
  const verdict = await inStep(n, () =>
    generateJson({
      task: "qa",
      schema: QaVerdictSchema,
      images,
      prompt: fillPrompt("qa", {
        curriculum: ctx.curriculumLabel,
        sceneId: r.sceneId,
        title: scene.spec.title,
        goal: scene.spec.goal,
        narration: scene.spec.narration,
        visual: scene.spec.visual,
      }),
      maxTokens: 2000,
    })
  );
  await updateScene(n.runId, r.sceneId, r.version, { qa: verdict, frames: null });
  await addSceneHistory(n.runId, r.sceneId, r.version, {
    step: n.nodeId, kind: "qa", summary: `${verdict.verdict}${verdict.findings.length ? `: ${verdict.findings.join("; ")}` : ""}`,
  });
  if (verdict.verdict === "major" && scene.patches < LIMITS.maxPatchesPerScene) {
    throw new Error(`Visual check found major problems: ${verdict.findings.join("; ")}`.slice(0, 2000));
  }
}

// ---- degrade --------------------------------------------------------------------------

/**
 * accept_degraded without a rendered clip: a title card with the scene's title and
 * narration (the voice still explains it), so the video stays complete.
 */
export async function degradeStep(n: ClaimedNode): Promise<void> {
  const { r, scene, dir } = await sceneOf(n);
  const seconds = sceneSeconds(scene);
  const code = path.join(dir, "scene.py");
  await writeFile(code, titleCardScript(r.sceneId, scene.spec.title, seconds, scene.spec.narration), "utf-8");
  const out = await renderClip(n, scene, dir, code);
  await updateScene(n.runId, r.sceneId, r.version, {
    code_path: slash(code), clean_code_path: slash(code), clip_path: out.clip, clip_seconds: out.seconds,
    thumb_path: await thumbnail(out.clip, out.seconds, dir), status: "degraded",
  });
  await addSceneHistory(n.runId, r.sceneId, r.version, {
    step: n.nodeId, kind: "degraded", summary: "Shown as a title card with the narration",
  });
}
