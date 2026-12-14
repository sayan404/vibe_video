import { copyFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { settleRunHolds } from "../../billing/credits.js";
import { withTx } from "../../db/pool.js";
import { publishVideo } from "../../delivery/videos.js";
import { generateJson } from "../../llm/claude.js";
import { mergeArtifacts, type ClaimedNode, type GraphPatch } from "../../orchestrator/store.js";
import { buildCaptionCues, burnCaptionsArgs, toSrt } from "../../pipeline/captions.js";
import { hostPath, runInSandboxOrThrow } from "../../sandbox/runner.js";
import { probeDurationSeconds, sampleFrames } from "../../utils/videoFrames.js";
import { concatClips, estimateFits, fillPrompt, inStep, loadRunContext } from "../context.js";
import { getPlan, liveScenes, type SceneRow } from "../db.js";
import { ensureDir, runDirOf, slash } from "../paths.js";
import { FinalQaSchema } from "../schemas.js";

export function deliveryDir(runId: string, round: number): string {
  return path.join(runDirOf(runId), "deliveries", `r${round}`);
}

/** Caption cues timed to each scene's own narration within the joined video. */
export function sceneCaptionTimeline(scenes: Array<Pick<SceneRow, "clip_seconds" | "audio_seconds">>) {
  let t = 0;
  return {
    frames: scenes.map((s, i) => {
      const clip = s.clip_seconds ?? 0;
      const spoken = s.audio_seconds ? Math.min(clip, s.audio_seconds + 0.35) : clip;
      const frame = { frameId: i + 1, planned: clip, start: t, end: t + spoken };
      t += clip;
      return frame;
    }),
  };
}

export async function assembleStep(n: ClaimedNode): Promise<GraphPatch> {
  const { runId } = n;
  const round = Number(n.input.round ?? 0);
  const all = await liveScenes(runId);
  const scenes = all.filter((s) => s.clip_path && (s.status === "ready" || s.status === "degraded"));
  const missing = all.filter((s) => !scenes.includes(s)).map((s) => s.scene_id);
  if (scenes.length === 0) throw new Error("No scene has a rendered clip: nothing to assemble.");

  const dir = await ensureDir(deliveryDir(runId, round));
  const joined = path.join(dir, "joined.mp4");
  await concatClips(runId, dir, scenes.map((s) => s.clip_path!), joined);

  const cues = buildCaptionCues(
    scenes.map((s, i) => ({ frameId: i + 1, voiceoverScript: s.spec.narration, beats: s.narration_beats })),
    sceneCaptionTimeline(scenes)
  );
  const srt = path.join(dir, "captions.srt");
  await writeFile(srt, toSrt(cues), "utf-8");

  const final = path.join(dir, "final.mp4");
  if (process.env.VV_CAPTIONS === "off") {
    await copyFile(joined, final);
  } else {
    await runInSandboxOrThrow({
      tool: "ffmpeg",
      label: "burn-captions",
      workDir: dir,
      timeoutMs: 15 * 60 * 1000,
      args: burnCaptionsArgs(hostPath(joined), "captions.srt", hostPath(final)),
    });
  }
  const seconds = await probeDurationSeconds(final);
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify({
    round, seconds, scenes: scenes.map((s) => ({ id: s.scene_id, version: s.version, status: s.status, clip: s.clip_path })),
    missing,
  }, null, 2), "utf-8");
  await mergeArtifacts(runId, {
    renderedVideoPath: slash(final), captionedVideoPath: slash(final), captionsPath: slash(srt),
  });
  return {
    stage: "DELIVERING",
    events: [{ kind: "assembled", nodeId: n.nodeId, data: { round, seconds, scenes: scenes.length, missing } }],
  };
}

export async function qaFinalStep(n: ClaimedNode): Promise<void> {
  const ctx = await loadRunContext(n.runId);
  const round = Number(n.input.round ?? 0);
  if (!(await estimateFits(n.runId, "qafinal"))) return;
  const final = path.join(deliveryDir(n.runId, round), "final.mp4");
  const plan = await getPlan(n.runId, ctx.planVersion);
  const images = await sampleFrames(final, 6);
  const review = await inStep(n, () =>
    generateJson({
      task: "qa",
      schema: FinalQaSchema,
      images,
      prompt: fillPrompt("qafinal", {
        curriculum: ctx.curriculumLabel,
        title: plan?.plan.title ?? "",
        summary: plan?.plan.summary ?? "",
      }),
      maxTokens: 2500,
      label: "qa-final",
    })
  );
  const p = path.join(deliveryDir(n.runId, round), "review.json");
  await writeFile(p, JSON.stringify(review, null, 2), "utf-8");
  await mergeArtifacts(n.runId, { critiqueJson: slash(p) });
}

/** Stores the video (R2 when configured) and finishes; the email goes out with the same commit. */
export async function deliverStep(n: ClaimedNode): Promise<GraphPatch> {
  const round = Number(n.input.round ?? 0);
  const final = path.join(deliveryDir(n.runId, round), "final.mp4");
  const stored = await publishVideo(n.runId, round, final);
  const seconds = await probeDurationSeconds(final).catch(() => undefined);
  // Charge the real cost of this round (at most what was held) and give back the rest.
  // Idempotent, so a retried deliver step never charges twice.
  const charged = await withTx((c) => settleRunHolds(c, n.runId, "charge"));
  return {
    stage: "COMPLETED",
    events: [{ kind: "delivered", nodeId: n.nodeId, data: { round, storage: stored.backend, seconds, charged } }],
    notify: [{ kind: "video_ready", key: `ready:r${round}`, data: { round, seconds } }],
  };
}
