/**
 * Burned-in captions: narration text timed to the real frame times recorded by the
 * render (VVScene timeline), shown in the reserved strip at the bottom of the frame.
 */

import { z } from "zod";
import type { HostPath } from "../sandbox/runner.js";

export const TimelineFrameSchema = z
  .object({
    frameId: z.number().int(),
    planned: z.number(),
    start: z.number(),
    end: z.number().optional(),
    actual: z.number().optional(),
    animated: z.number().optional(),
    static: z.number().optional(),
    longestStill: z.number().optional(),
    overrun: z.number().optional(),
  })
  .passthrough();

export const TimelineIssueSchema = z
  .object({ frameId: z.number().int(), kind: z.string(), message: z.string() })
  .passthrough();

export const TimelineSchema = z
  .object({
    version: z.number().optional(),
    frames: z.array(TimelineFrameSchema),
    issues: z.array(TimelineIssueSchema).default([]),
    errors: z.array(z.string()).default([]),
    totalDuration: z.number(),
    staticSeconds: z.number().default(0),
    staticShare: z.number().default(0),
    longestStill: z.object({ seconds: z.number(), frameId: z.number() }).passthrough().optional(),
  })
  .passthrough();

export type Timeline = z.infer<typeof TimelineSchema>;

export interface CaptionCue {
  start: number;
  end: number;
  text: string;
}

const MAX_LINE = 42;
const MAX_CUE = 2 * MAX_LINE;
/** Time left at the end of a frame for its fade out, when no caption shows. */
const FRAME_TAIL = 0.35;
const FRAME_LEAD = 0.15;

/** Sentences of a narration (English . ! ? and the Hindi / Bengali danda । and ॥). */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?।॥])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Splits narration into caption-sized pieces: sentences, then at most two lines of words. */
export function splitIntoCues(text: string): string[] {
  const sentences = splitSentences(text);
  const cues: string[] = [];
  for (const sentence of sentences) {
    let cur = "";
    for (const word of sentence.split(" ")) {
      const next = cur ? `${cur} ${word}` : word;
      if (next.length > MAX_CUE && cur) {
        cues.push(cur);
        cur = word;
      } else {
        cur = next;
      }
    }
    if (cur) cues.push(cur);
  }
  return cues;
}

/** Breaks a cue into at most two balanced lines. */
export function wrapCue(text: string): string {
  if (text.length <= MAX_LINE) return text;
  const words = text.split(" ");
  let best = text;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = `${a}\n${b}`;
    }
  }
  return best;
}

/** Sentence timing inside a frame's narration audio (seconds from the frame's start). */
export interface NarrationBeat {
  start: number;
  end: number;
  text: string;
}

/** Spreads `text` over [from, to] in caption-sized pieces, weighted by length. */
function spread(text: string, from: number, to: number, out: CaptionCue[]): void {
  const pieces = splitIntoCues(text);
  const weights = pieces.map((p) => Math.max(1, p.length));
  const total = weights.reduce((s, w) => s + w, 0);
  let at = from;
  pieces.forEach((p, i) => {
    const len = ((to - from) * weights[i]!) / total;
    out.push({ start: at, end: at + len, text: wrapCue(p) });
    at += len;
  });
}

export function buildCaptionCues(
  frames: Array<{ frameId: number; voiceoverScript: string; beats?: NarrationBeat[] | null }>,
  timeline: Pick<Timeline, "frames">
): CaptionCue[] {
  const byId = new Map(timeline.frames.map((f) => [f.frameId, f]));
  const cues: CaptionCue[] = [];
  for (const frame of frames) {
    const t = byId.get(frame.frameId);
    if (!t) continue;
    if (frame.beats?.length) {
      // Each sentence is shown exactly while it is spoken.
      const frameEnd = t.end ?? t.start + (t.actual ?? t.planned);
      for (const b of frame.beats) {
        const from = t.start + b.start;
        const to = Math.min(frameEnd, t.start + b.end + 0.2);
        if (to - from > 0.2) spread(b.text, from, to, cues);
      }
      continue;
    }
    const end = t.end ?? t.start + (t.actual ?? t.planned);
    const from = t.start + FRAME_LEAD;
    const to = Math.max(from + 0.5, end - FRAME_TAIL);
    spread(frame.voiceoverScript, from, to, cues);
  }
  return cues;
}

function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`;
}

export function toSrt(cues: CaptionCue[]): string {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join("\n");
}

/**
 * ffmpeg arguments that burn `srtFile` (a name relative to the job's working
 * directory) into the video. Style: white text on a translucent box, inside the
 * bottom strip the layout grid keeps free (y < -3.0 of 8 units, i.e. 12.5%).
 */
export function burnCaptionsArgs(input: HostPath, srtFile: string, output: HostPath): Array<string | HostPath> {
  // libass scales these to a 288-px-high canvas.
  const style = [
    // Hindi / Bengali glyphs come from the Noto fonts in the render image (fontconfig fallback).
    "FontName=DejaVu Sans",
    "FontSize=12",
    "PrimaryColour=&H00FFFFFF",
    "BackColour=&H80000000",
    "OutlineColour=&H80000000",
    "BorderStyle=3",
    "Outline=1",
    "Shadow=0",
    "MarginV=8",
    "Alignment=2",
  ].join(",");
  return [
    "-y",
    "-i", input,
    "-vf", `subtitles=${srtFile}:force_style='${style}'`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "copy",
    output,
  ];
}
