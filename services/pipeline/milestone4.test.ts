import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { audienceForClass, CurriculumSchema, curriculumContext, curriculumTitle } from "../curriculum/curriculum.js";
import { TopicResearchInputSchema } from "../gemini/research.js";
import { collectFrameContractErrors } from "../gemini/manimGenerator.js";
import { stripLineNumbers } from "../iteration/repair.js";
import { documentedComponents, manimKnowledge } from "../knowledge/index.js";
import { buildCaptionCues, burnCaptionsArgs, splitIntoCues, toSrt, wrapCue } from "./captions.js";
import { assessProbe, frameMarkerErrors } from "./quality.js";
import { estimateRunUsd, estimateStepUsd } from "./stepCost.js";
import type { ProbeReport } from "./render.js";
import {
  applyNarrationTiming,
  checkNarrationBudget,
  frameSecondsFor,
  wordBudget,
  wordCount
} from "./timing.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("curriculum", () => {
  it("accepts each board within its classes and rejects others", () => {
    assert.ok(CurriculumSchema.safeParse({ board: "CBSE", classLevel: 6, subject: "math" }).success);
    assert.ok(CurriculumSchema.safeParse({ board: "WBCHSE", classLevel: 12, subject: "physics" }).success);
    assert.ok(!CurriculumSchema.safeParse({ board: "WBBSE", classLevel: 11, subject: "math" }).success);
    assert.ok(!CurriculumSchema.safeParse({ board: "WBCHSE", classLevel: 9, subject: "math" }).success);
    assert.ok(!CurriculumSchema.safeParse({ board: "CBSE", classLevel: 5, subject: "math" }).success);
    assert.ok(!CurriculumSchema.safeParse({ board: "CBSE", classLevel: 9, subject: "chemistry" }).success);
  });

  it("is optional on the run input, so older runs still load", () => {
    assert.ok(TopicResearchInputSchema.safeParse({ topic: "x", targetAudience: "beginner", desiredDurationMinutes: 1 }).success);
  });

  it("builds titles, audience levels and context", () => {
    assert.equal(curriculumTitle({ board: "ICSE", classLevel: 11, subject: "math" }), "ISC Class 11 · Mathematics");
    assert.equal(audienceForClass(7), "beginner");
    assert.equal(audienceForClass(10), "intermediate");
    assert.equal(audienceForClass(12), "advanced");
    const ctx = curriculumContext({ board: "CBSE", classLevel: 9, subject: "physics", chapter: "Motion" });
    assert.match(ctx, /NCERT/);
    assert.match(ctx, /Chapter \/ unit: Motion/);
    assert.match(ctx, /SI units/);
    assert.equal(curriculumContext(undefined), "");
  });
});

describe("narration timing", () => {
  it("counts words", () => {
    assert.equal(wordCount("Hello, world! It's 9.8 m/s² today."), 7); // "m/s²" reads as two words
    assert.equal(wordCount("   "), 0);
  });

  it("derives frame length from narration at 150 wpm", () => {
    const thirty = Array.from({ length: 30 }, () => "word").join(" ");
    // 30 words = 12 s + 1.2 s beat = 13.2 -> 13.5
    assert.equal(frameSecondsFor(thirty, 150), 13.5);
    assert.equal(frameSecondsFor("Hi", 150), 3); // minimum
    const frames = applyNarrationTiming([{ frameId: 1, voiceoverScript: thirty, durationSeconds: 40 }], 150);
    assert.equal(frames[0]!.durationSeconds, 13.5);
  });

  it("flags narration far over the word budget", () => {
    const long = Array.from({ length: 60 }, () => "word").join(" ");
    const frames = Array.from({ length: 6 }, (_, i) => ({ frameId: i + 1, voiceoverScript: long, durationSeconds: 5 }));
    const b = checkNarrationBudget(frames, 60, 150);
    assert.equal(b.budgetWords, wordBudget(60, 6, 150));
    assert.equal(b.totalWords, 360);
    assert.ok(b.overBudget);
    assert.ok(b.projectedSeconds > 120);
    const short = frames.map((f) => ({ ...f, voiceoverScript: "a few words only here" }));
    assert.ok(!checkNarrationBudget(short, 60, 150).overBudget);
  });
});

describe("captions", () => {
  it("splits narration into sentence cues of at most two lines", () => {
    const cues = splitIntoCues("Short one. " + "This sentence keeps going and going well past the length of a single caption cue on screen. End.");
    assert.equal(cues[0], "Short one.");
    for (const c of cues) assert.ok(c.length <= 84, c);
    assert.equal(cues.at(-1), "End.");
    assert.equal(wrapCue("tiny"), "tiny");
    const wrapped = wrapCue("the quick brown fox jumps over the lazy dog again and again");
    assert.equal(wrapped.split("\n").length, 2);
  });

  it("times cues inside the recorded frame times", () => {
    const cues = buildCaptionCues(
      [
        { frameId: 1, voiceoverScript: "One. Two." },
        { frameId: 2, voiceoverScript: "Three." }
      ],
      { frames: [{ frameId: 1, planned: 4, start: 0, end: 4 }, { frameId: 2, planned: 3, start: 4, end: 7.1 }] }
    );
    assert.equal(cues.length, 3);
    assert.ok(Math.abs(cues[0]!.start - 0.15) < 1e-9);
    assert.ok(cues[1]!.end <= 4 - 0.35 + 1e-9);
    assert.ok(cues[2]!.start >= 4);
    assert.ok(cues[2]!.end <= 7.1);
    const srt = toSrt(cues);
    assert.match(srt, /^1\n00:00:00,150 --> 00:00:0\d,\d{3}\nOne\.\n/);
  });

  it("burns captions with a relative subtitle file", () => {
    const args = burnCaptionsArgs({ hostPath: "in.mp4" } as never, "captions.srt", { hostPath: "out.mp4" } as never);
    const vf = args[args.indexOf("-vf") + 1] as string;
    assert.match(vf, /^subtitles=captions\.srt:force_style='/);
  });
});

describe("codegen contract", () => {
  const storyboard = [{ frameId: 1, durationSeconds: 6 }, { frameId: 2, durationSeconds: 8.5 }];
  const good = [
    "from manim import *",
    "from vv_components import *",
    "class StoryboardScene(VVScene):",
    "    def construct(self):",
    "        # Frame 1: A",
    "        self.begin_frame(1, 6)",
    "        self.end_frame()",
    "        # Frame 2: B",
    "        self.begin_frame(2, 8.5)",
    "        self.end_frame(keep=[x])",
  ].join("\n");

  it("accepts a script that follows the contract", () => {
    assert.deepEqual(collectFrameContractErrors(good, storyboard), []);
  });

  it("reports wrong durations, missing frames and missing end_frame", () => {
    const bad = good.replace("self.begin_frame(2, 8.5)", "self.begin_frame(2, 9)").replace("self.end_frame(keep=[x])", "");
    const errors = collectFrameContractErrors(bad, storyboard);
    assert.ok(errors.some((e) => e.includes("must use the storyboard duration 8.5")));
    assert.ok(errors.some((e) => e.includes("found 1 for 2 frames")));
    const legacy = good.replace("(VVScene)", "(Scene)").replace("from vv_components import *\n", "");
    assert.equal(collectFrameContractErrors(legacy, storyboard).length, 2);
  });

  it("strips line numbers a repair copied back", () => {
    assert.equal(stripLineNumbers(" 1 | from manim import *\n 2 | x = 1"), "from manim import *\nx = 1");
    assert.equal(stripLineNumbers("a = [1 | 2]\nb = 2"), "a = [1 | 2]\nb = 2");
  });
});

describe("probe assessment", () => {
  const timeline = {
    frames: [
      { frameId: 1, planned: 10, start: 0, end: 10, actual: 10, static: 8, overrun: 0 },
      { frameId: 2, planned: 5, start: 10, end: 17, actual: 7, static: 0, overrun: 2 }
    ],
    issues: [{ frameId: 2, kind: "overlap", message: "Text \"a\" overlaps Text \"b\"" }],
    errors: [],
    totalDuration: 17,
    staticSeconds: 8,
    staticShare: 8 / 17,
    longestStill: { seconds: 8, frameId: 1 }
  };

  it("turns layout, overrun and still-picture findings into problems", () => {
    const report = { ok: true, lint: { errors: [], warnings: [], usesVVScene: true }, runtimeError: null, timeline } as ProbeReport;
    const a = assessProbe(report, { maxStaticShare: 0.3, maxStillSeconds: 6, maxOverrunSeconds: 1 });
    assert.equal(a.errors.length, 0);
    const text = a.problems.join("\n");
    assert.match(text, /\[overlap\]/);
    assert.match(text, /\[overrun\]/);
    assert.match(text, /47% of the video is a still picture/);
    assert.match(text, /nothing moves for 8\.0s/);
  });

  it("treats lint and runtime errors as errors and skips quality then", () => {
    const report = {
      ok: false,
      lint: { errors: [{ line: 3, message: "name 'Circcle' is not defined" }], warnings: [], usesVVScene: true },
      runtimeError: { message: "AttributeError: x", line: 9, code: "c.foo()" },
      timeline
    } as ProbeReport;
    const a = assessProbe(report);
    assert.equal(a.errors.length, 2);
    assert.match(a.errors[0]!, /line 3: name 'Circcle'/);
    assert.equal(a.problems.length, 0);
  });
});

describe("knowledge pack", () => {
  it("documents exactly the components the Python package exports", () => {
    const r = spawnSync(process.env.PYTHON || "python",
      ["-c", "import vv_components.components as c; print(','.join(c.__all__))"],
      { cwd: path.join(repoRoot, "python", "manim_renderer"), encoding: "utf-8", timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const exported = r.stdout.trim().split(",").sort();
    assert.deepEqual(documentedComponents().sort(), exported);
  });

  it("is stable text with no per-run placeholders", () => {
    assert.ok(!manimKnowledge().includes("{{"));
    assert.ok(manimKnowledge().length > 8000);
  });
});

describe("step cost estimates", () => {
  function withEnv<T>(env: Record<string, string>, fn: () => T): T {
    const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return fn();
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("prices codegen as the costliest step, near the measured $0.59", () => {
    const codegen = estimateStepUsd("phase3_manim_codegen");
    assert.ok(codegen > 0.5 && codegen < 0.75, `codegen ${codegen}`);
    for (const s of ["phase1_research", "phase2_storyboard", "phase4_manim_render", "phase9_audio"] as const) {
      assert.ok(estimateStepUsd(s) < codegen, s);
    }
    assert.equal(estimateStepUsd("phase7_export"), 0);
  });

  it("keeps a whole video near the measured $0.74-0.82 and follows model settings", () => {
    const base = estimateRunUsd();
    assert.ok(base > 0.7 && base < 1.1, `run ${base}`);
    const sonnet = withEnv({ VV_CLAUDE_MODEL_CODEGEN: "claude-sonnet-5-5" }, () => estimateRunUsd());
    assert.ok(sonnet < base);
    assert.equal(withEnv({ VV_SNIPPETS: "off" }, () => estimateStepUsd("phase3_5_complex_anim")), 0);
  });

  it("would have stopped the eval's second video before codegen, not after", () => {
    // Measured: $0.118 spent before codegen, run cap $0.68.
    assert.ok(0.118 + estimateStepUsd("phase3_manim_codegen") > 0.68);
  });
});

describe("frame markers (same rules as the renderer)", () => {
  const ok = ["class S(VVScene):", "    def construct(self):", "        # Frame 1: Intro", "        self.begin_frame(1, 6.5)", "        self.end_frame()"].join("\n");
  it("accepts a script with numbered frame comments and begin_frame", () => {
    assert.deepEqual(frameMarkerErrors(ok), []);
    assert.deepEqual(frameMarkerErrors(`# Frame 1: A\nself.begin_frame(1, 3)\n# Frame 2: B\nself.begin_frame(2, 4)`), []);
  });
  it("rejects a script without '# Frame N:' comments", () => {
    const errs = frameMarkerErrors(ok.replace("# Frame 1: Intro", "# Intro"));
    assert.equal(errs.length, 1);
    assert.match(errs[0]!, /no '# Frame N: Title' comment/);
  });
  it("rejects gaps in numbering and frames without a duration", () => {
    assert.match(frameMarkerErrors(`# Frame 2: A\nself.begin_frame(2, 3)`).join("\n"), /numbered 1, 2, 3/);
    assert.match(frameMarkerErrors(`# Frame 1: A\nself.play(x)`).join("\n"), /no self.begin_frame\(1/);
  });
});
