import type { Timeline } from "./captions.js";
import type { ProbeReport } from "./render.js";

/**
 * Turns a dry-run probe report into a decision for the render step:
 * - errors: the script cannot render (lint error, exception, broken frame contract);
 *   it must be repaired.
 * - problems: it renders, but looks wrong (off screen, overlapping text, text in the
 *   subtitle strip, frames overrunning their narration, the picture standing still
 *   too long). One repair attempt is spent on these; if that fails, the last
 *   working script is rendered anyway.
 */

export interface QualityLimits {
  /** Largest share of the video that may be a still picture. */
  maxStaticShare: number;
  /** Longest single still stretch, seconds. */
  maxStillSeconds: number;
  /** Overrun per frame tolerated before it counts as a problem, seconds. */
  maxOverrunSeconds: number;
}

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function qualityLimits(): QualityLimits {
  return {
    maxStaticShare: envNumber("VV_MAX_STATIC_SHARE", 0.3),
    maxStillSeconds: envNumber("VV_MAX_STILL_SECONDS", 6),
    maxOverrunSeconds: envNumber("VV_MAX_OVERRUN_SECONDS", 1),
  };
}

export interface ProbeAssessment {
  errors: string[];
  problems: string[];
  /** Short numbers for logs and the eval report. */
  stats: { staticShare: number; longestStill: number; totalDuration: number; issueCount: number } | null;
}

function lineRef(line: number | null | undefined): string {
  return line ? `line ${line}: ` : "";
}

export function timelineProblems(t: Timeline, limits = qualityLimits()): string[] {
  const problems: string[] = [];
  for (const issue of t.issues) {
    if (issue.kind === "overrun") continue; // judged below with a tolerance
    problems.push(`Frame ${issue.frameId} [${issue.kind}]: ${issue.message}`);
  }
  for (const f of t.frames) {
    if ((f.overrun ?? 0) > limits.maxOverrunSeconds) {
      problems.push(
        `Frame ${f.frameId} [overrun]: its animations take ${(f.actual ?? 0).toFixed(1)}s but the narration is ${f.planned.toFixed(1)}s; shorten run_times in this frame`
      );
    }
  }
  if (t.staticShare > limits.maxStaticShare) {
    const worst = [...t.frames]
      .sort((a, b) => (b.static ?? 0) / b.planned - (a.static ?? 0) / a.planned)
      .slice(0, 4)
      .map((f) => `Frame ${f.frameId}: ${(f.static ?? 0).toFixed(1)}s of ${f.planned.toFixed(1)}s still`)
      .join("; ");
    problems.push(
      `[still picture] ${(t.staticShare * 100).toFixed(0)}% of the video is a still picture (limit ${(limits.maxStaticShare * 100).toFixed(0)}%). Worst: ${worst}. Spread reveals and meaningful motion across each frame's narration.`
    );
  }
  const still = t.longestStill;
  if (still && still.seconds > limits.maxStillSeconds) {
    problems.push(
      `Frame ${still.frameId} [still picture]: nothing moves for ${still.seconds.toFixed(1)}s (limit ${limits.maxStillSeconds}s). Add animation during that part of the narration.`
    );
  }
  return problems;
}

export function assessProbe(report: ProbeReport, limits = qualityLimits()): ProbeAssessment {
  const errors: string[] = [];
  for (const e of report.lint?.errors ?? []) errors.push(`Lint error, ${lineRef(e.line)}${e.message}`);
  if (report.runtimeError) {
    const r = report.runtimeError;
    errors.push(
      `Runtime error, ${lineRef(r.line)}${r.message}${r.code ? `\n  code: ${r.code}` : ""}` +
        (r.traceback ? `\n  traceback (end):\n${r.traceback.split("\n").slice(-12).join("\n")}` : "")
    );
  }
  const t = report.timeline;
  for (const e of t?.errors ?? []) errors.push(`Frame contract error: ${e}`);
  const problems = t && errors.length === 0 ? timelineProblems(t, limits) : [];
  return {
    errors,
    problems,
    stats: t
      ? {
          staticShare: t.staticShare,
          longestStill: t.longestStill?.seconds ?? 0,
          totalDuration: t.totalDuration,
          issueCount: t.issues.length,
        }
      : null,
  };
}

export function formatForRepair(items: string[]): string {
  return items.map((s, i) => `${i + 1}. ${s}`).join("\n");
}

/**
 * The renderer reads frame timing from `# Frame N: Title` comments followed by
 * `self.begin_frame(N, seconds)` (or literal `self.wait(s)`) and refuses scripts without
 * them (render_entrypoint.py, _extract_metadata). The probe doesn't, so check the same
 * rules here: a missing marker then goes to the fix step instead of failing the render.
 */
export function frameMarkerErrors(script: string): string[] {
  const frameRe = /^\s*#\s*Frame\s+(\d+)\s*:?\s*(.*)$/;
  const beginRe = /^\s*self\.begin_frame\(\s*\d+\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\)/;
  const specRe = /^\s*SPEC\s*=\s*\{.*?"seconds":\s*([0-9]+(?:\.[0-9]+)?)/;
  const waitRe = /^\s*self\.wait\(\s*([0-9]+(?:\.[0-9]+)?)\s*\)/;
  const frames: Array<{ id: number; planned?: number; waits: number }> = [];
  for (const line of script.split(/\r?\n/)) {
    const f = frameRe.exec(line);
    if (f) {
      frames.push({ id: Number(f[1]), waits: 0 });
      continue;
    }
    const cur = frames[frames.length - 1];
    if (!cur) continue;
    const b = beginRe.exec(line) ?? (cur.planned === undefined ? specRe.exec(line) : null);
    if (b) {
      cur.planned = Number(b[1]);
      continue;
    }
    const w = waitRe.exec(line);
    if (w) cur.waits += Number(w[1]);
  }
  if (frames.length === 0) {
    return [
      "Frame contract error: the script has no '# Frame N: Title' comment, so the renderer can't time it. " +
        "Put '# Frame 1: <title>' on its own line right before self.begin_frame(1, <seconds>).",
    ];
  }
  const errors: string[] = [];
  frames.forEach((f, i) => {
    if (f.id !== i + 1) errors.push(`Frame contract error: frame comments must be numbered 1, 2, 3...; found '# Frame ${f.id}' where '# Frame ${i + 1}' was expected.`);
    if ((f.planned ?? f.waits) <= 0) errors.push(`Frame contract error: '# Frame ${f.id}' has no self.begin_frame(${f.id}, <seconds>) after it.`);
  });
  return errors;
}
