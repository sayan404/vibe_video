import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { compileBuild, fixAndRecheck, parseStepId, sceneChain } from "./compiler.js";
import { defaultPatch, LIMITS, validatePatch, validatePlan, type PatchContext } from "./guardrails.js";
import { estimateStepUsd } from "./registry.js";
import type { PatchAction, Plan, SceneSpec } from "./schemas.js";
import { sceneCaptionTimeline } from "./steps/deliver.js";
import { estimatePlanUsd, normalizePlan, sceneRange } from "./steps/planning.js";
import { errorSignature } from "./steps/scene.js";
import { componentsFromChanges } from "./steps/supervise.js";
import { pyLiteral, templateScript, templateSpec, titleCardScript } from "./templateScript.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function scene(id: string, over: Partial<SceneSpec> = {}): SceneSpec {
  return {
    id, title: `Scene ${id}`, goal: "Understand it", route: "scene.math",
    narration: "When we add two fractions we first make their denominators the same, then we add the tops.",
    visual: "Two fraction bars side by side.", components: [], caption: "", startState: "", endState: "", qa: "full",
    ...over,
  };
}

function plan(scenes: SceneSpec[]): Plan {
  return { title: "T", summary: "S", style: "", scenes, qaFinal: false };
}

const action = (a: Partial<PatchAction> & Pick<PatchAction, "type" | "scene">): PatchAction => ({
  route: "", changes: "", narration: "", into: [], ...a,
});

function ctx(over: Partial<PatchContext> = {}): PatchContext {
  return {
    trigger: "check_failed",
    scenes: new Map([["s2", {
      sceneId: "s2", route: "scene.math", narration: scene("s2").narration, patches: 0, tried: [],
      isSplitPart: false, hasRenderedClip: false,
    }]]),
    supervisorCalls: 0, budgetLeftUsd: 5, videoSeconds: 60, maxVideoSeconds: 90,
    optionalNodes: new Set(["qa.s3.v1"]), activeNodes: 20,
    ...over,
  };
}

describe("graph compiler", () => {
  it("chains narrate -> build -> check -> render -> qa -> assemble", () => {
    const c = sceneChain({ sceneId: "s2", version: 1, mode: "write", narrate: true, qa: true, assembleId: "assemble.r0" });
    assert.deepEqual(c.addNodes.map((n) => n.nodeId), ["narrate.s2.v1", "build.s2.v1", "check.s2.v1.1", "render.s2.v1", "qa.s2.v1"]);
    assert.deepEqual(c.addEdges.at(-1), ["qa.s2.v1", "assemble.r0"]);
    assert.equal(c.addNodes.find((n) => n.route === "qa")!.optional, true);
    assert.deepEqual(c.addNodes.map((n) => n.queue), ["io", "llm", "render", "render", "llm"]);
  });

  it("degrade chains skip build and check", () => {
    const c = sceneChain({ sceneId: "s4", version: 3, mode: "degrade", narrate: false, qa: false, assembleId: "assemble.r1" });
    assert.deepEqual(c.addNodes.map((n) => n.nodeId), ["degrade.s4.v3"]);
    assert.deepEqual(c.addEdges, [["degrade.s4.v3", "assemble.r1"]]);
  });

  it("compiles a build round with an optional final review", () => {
    const p = compileBuild([
      { sceneId: "s1", version: 1, mode: "template", qa: false, narrate: true },
      { sceneId: "s2", version: 1, mode: "write", qa: true, narrate: true },
    ], 0, true);
    const ids = p.addNodes!.map((n) => n.nodeId);
    assert.ok(ids.includes("assemble.r0") && ids.includes("qafinal.r0") && ids.includes("deliver.r0"));
    assert.ok(p.addEdges!.some(([a, b]) => a === "render.s1.v1" && b === "assemble.r0"));
    assert.ok(p.addEdges!.some(([a, b]) => a === "qafinal.r0" && b === "deliver.r0"));
    // every edge points at a node of the patch
    for (const [a, b] of p.addEdges!) assert.ok(ids.includes(a) && ids.includes(b), `${a} -> ${b}`);
  });

  it("a fix moves the new check in front of the render", () => {
    const p = fixAndRecheck("s2", 1, 1, "error");
    assert.deepEqual(p.removeEdges, [["check.s2.v1.1", "render.s2.v1"]]);
    assert.deepEqual(p.addEdges, [["check.s2.v1.1", "fix.s2.v1.1"], ["fix.s2.v1.1", "check.s2.v1.2"], ["check.s2.v1.2", "render.s2.v1"]]);
  });

  it("parses step ids", () => {
    assert.deepEqual(parseStepId("check.s3a.v2.1"), { route: "check", sceneId: "s3a", version: 2, n: 1 });
    assert.deepEqual(parseStepId("assemble.r1"), { route: "assemble", round: 1 });
    assert.deepEqual(parseStepId("supervise.s3.2"), { route: "supervise", sceneId: "s3", n: 2 });
    assert.deepEqual(parseStepId("plan.2"), { route: "plan", n: 2 });
  });
});

describe("plan guardrails", () => {
  it("accepts a reasonable plan", () => {
    const p = plan([scene("s1"), scene("s2"), scene("s3"), scene("s4"), scene("s5")]);
    assert.deepEqual(validatePlan(p, 40), []);
  });

  it("rejects symbols in narration, empty templates and a wrong length", () => {
    const p = plan([
      scene("s1", { narration: "Here x^2 = 4 so x = 2." }),
      scene("s2", { route: "scene.template", components: [] }),
    ]);
    const v = validatePlan(p, 120);
    assert.ok(v.some((s) => s.includes("speakable")));
    assert.ok(v.some((s) => s.includes("1-2 components")));
    assert.ok(v.some((s) => s.includes("only about")));
  });

  it("rejects too many words in one scene", () => {
    const long = Array.from({ length: LIMITS.maxSceneWords + 5 }, () => "word").join(" ");
    assert.ok(validatePlan(plan([scene("s1", { narration: long }), scene("s2")]), 60).some((s) => s.includes("words")));
  });

  it("normalizes ids and turns empty templates into custom scenes", () => {
    const n = normalizePlan(plan([scene("a"), scene("b", { route: "scene.template" })]));
    assert.deepEqual(n.scenes.map((s) => [s.id, s.route]), [["s1", "scene.math"], ["s2", "scene.custom"]]);
  });

  it("scene range grows with the length", () => {
    assert.deepEqual(sceneRange(60), [2, 5]);
    assert.deepEqual(sceneRange(180), [7, 12]);
  });

  it("estimates cost: templates are cheaper than generated scenes", () => {
    const ai = estimatePlanUsd(plan([scene("s1"), scene("s2")]));
    const tpl = estimatePlanUsd(plan([
      scene("s1", { route: "scene.template", components: [{ type: "TitleCard", argsJson: "{}" }] }),
      scene("s2", { route: "scene.template", components: [{ type: "TitleCard", argsJson: "{}" }] }),
    ]));
    assert.ok(ai > tpl && tpl > 0);
    assert.equal(estimateStepUsd("build", "template"), 0);
    assert.ok(estimateStepUsd("build", "expert") > estimateStepUsd("build"));
  });
});

describe("supervisor guardrails", () => {
  it("accepts a reroute to a template with components", () => {
    const p = { reason: "r", actions: [action({ type: "reroute_scene", scene: "s2", route: "scene.template", changes: 'StepEquation {"steps": ["a"]}' })] };
    assert.deepEqual(validatePatch(p, ctx()), []);
  });

  it("refuses the expert fix before a cheaper action was tried", () => {
    const v = validatePatch({ reason: "r", actions: [action({ type: "escalate_fix", scene: "s2" })] }, ctx());
    assert.ok(v.some((s) => s.includes("before the expert fix")));
  });

  it("refuses actions not allowed for the trigger and unknown scenes", () => {
    const v = validatePatch({ reason: "r", actions: [
      action({ type: "renarrate_scene", scene: "s2", narration: "short" }),
      action({ type: "simplify_scene", scene: "s9", changes: "x" }),
    ] }, ctx({ trigger: "render_failed" }));
    assert.ok(v.some((s) => s.includes("not allowed")));
    assert.ok(v.some((s) => s.includes("unknown scene")));
  });

  it("only accept_degraded once a scene used its patches", () => {
    const c = ctx();
    c.scenes.get("s2")!.patches = LIMITS.maxPatchesPerScene;
    assert.ok(validatePatch({ reason: "r", actions: [action({ type: "simplify_scene", scene: "s2", changes: "x" })] }, c).length > 0);
    assert.deepEqual(validatePatch(defaultPatch(["s2"], "r"), c), []);
  });

  it("checks budget, length and splits", () => {
    const split = action({ type: "split_scene", scene: "s2", into: [
      { title: "a", goal: "g", route: "scene.math", narration: Array(60).fill("w").join(" "), visual: "v" },
      { title: "b", goal: "g", route: "scene.math", narration: Array(60).fill("w").join(" "), visual: "v" },
    ] });
    const v = validatePatch({ reason: "r", actions: [split] }, ctx({ budgetLeftUsd: 0.01, videoSeconds: 85 }));
    assert.ok(v.some((s) => s.includes("only $")));
    assert.ok(v.some((s) => s.includes("over the")));
  });

  it("skip_node only for optional steps", () => {
    assert.deepEqual(validatePatch({ reason: "r", actions: [action({ type: "skip_node", scene: "qa.s3.v1" })] }, ctx()), []);
    assert.ok(validatePatch({ reason: "r", actions: [action({ type: "skip_node", scene: "render.s3.v1" })] }, ctx()).length > 0);
  });

  it("reads template components from a reroute's changes", () => {
    const c = componentsFromChanges('Use StepEquation {"steps": ["a^2+b^2=c^2", "c=5"]} and FormulaBox {"formula": "c=5"}');
    assert.deepEqual(c.map((x) => x.type), ["StepEquation", "FormulaBox"]);
    assert.deepEqual(JSON.parse(c[0]!.argsJson).steps, ["a^2+b^2=c^2", "c=5"]);
    assert.deepEqual(componentsFromChanges("make it simpler"), []);
  });
});

describe("template scripts", () => {
  it("writes Python literals", () => {
    assert.equal(pyLiteral({ a: [1, true, null, "x\"y\\z\n"] }), '{"a": [1, True, None, "x\\"y\\\\z\\n"]}');
  });

  it("produces a script the template scene accepts", () => {
    const spec = templateSpec({
      title: "Adding fractions", seconds: 9.37,
      components: [{ type: "StepEquation", argsJson: JSON.stringify({ steps: ["\\frac{1}{2}+\\frac{1}{3}", "=\\frac{5}{6}"] }) }],
      caption: "Same denominator first",
    });
    const code = templateScript("s2", spec);
    assert.match(code, /class Scene_s2\(TemplateScene\):/);
    const check = [
      "import ast, sys, json",
      "src = sys.stdin.read()",
      "tree = ast.parse(src)",
      "cls = tree.body[-1]",
      "spec = ast.literal_eval(cls.body[0].value)",
      "print(json.dumps(spec))",
    ].join("\n");
    const r = spawnSync("python", ["-c", check], { input: code, encoding: "utf-8", cwd: repoRoot });
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.seconds, 9.37);
    assert.deepEqual(parsed.items[0].args.steps, ["\\frac{1}{2}+\\frac{1}{3}", "=\\frac{5}{6}"]);
    assert.equal(parsed.caption, "Same denominator first");
  });

  it("passes the scene linter (title card fallback too)", () => {
    for (const code of [
      templateScript("s1", { title: "T", seconds: 5, items: [{ type: "TitleCard", args: { title: "Hi" } }] }),
      titleCardScript("s3b", "Why it works", 7.5, "Because the areas match. Then more."),
    ]) {
      const r = spawnSync("python", ["-c", [
        "import sys, json",
        "from vv_components.lint import lint_script",
        "rep = lint_script(sys.stdin.read(), sys.argv[1])",
        "print(json.dumps(rep, default=str))",
      ].join("\n"), code.match(/class (\w+)/)![1]!], { input: code, encoding: "utf-8", cwd: path.join(repoRoot, "python", "manim_renderer") });
      assert.equal(r.status, 0, r.stderr);
      const rep = JSON.parse(r.stdout);
      assert.deepEqual(rep.errors, [], JSON.stringify(rep.errors));
    }
  });
});

describe("scene helpers", () => {
  it("blurs numbers and names in error signatures", () => {
    const a = errorSignature("Runtime error, line 12: AttributeError: 'Axes' object has no attribute 'get_x_label'");
    const b = errorSignature("Runtime error, line 40: AttributeError: 'Line' object has no attribute 'foo'");
    assert.equal(a, b);
    assert.match(a, /^runtime:/);
  });

  it("times captions to each scene's narration", () => {
    const t = sceneCaptionTimeline([
      { clip_seconds: 10, audio_seconds: 8 },
      { clip_seconds: 6, audio_seconds: null },
    ]);
    assert.deepEqual(t.frames.map((f) => [f.start, f.end]), [[0, 8.35], [10, 16]]);
  });
});
