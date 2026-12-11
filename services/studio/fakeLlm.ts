import type { FakeLlm } from "../llm/claude.js";
import type { Brief, Plan, QaVerdict, RefinePlan, SupervisorPatch } from "./schemas.js";

/**
 * Deterministic stand-in for Claude, for the no-cost end-to-end test of planned runs.
 * It walks every path of the engine: a question at intake, a template scene, a scene
 * whose first script fails and is fixed, a scene that keeps failing and is rerouted by
 * the supervisor, the optional final review, and a refinement.
 */

function goodScene(className: string, base: string, seconds: number, title: string): string {
  const spin = Math.max(1, Math.round((seconds - 3) * 0.8 * 10) / 10);
  return [
    "from manim import *",
    "from vv_components import *",
    "",
    "",
    `class ${className}(${base}):`,
    "    def construct(self):",
    `        # Frame 1: ${title}`,
    `        self.begin_frame(1, ${seconds})`,
    `        title = Header(${JSON.stringify(title)})`,
    "        self.play(Write(title), run_time=1.0)",
    "        sq = Square(side_length=2, color=BLUE)",
    "        self.play(Create(sq), run_time=1.0)",
    `        self.play(Rotate(sq, PI), run_time=${spin})`,
    "        self.end_frame()",
    "",
  ].join("\n");
}

function brokenScene(className: string, base: string, seconds: number): string {
  return goodScene(className, base, seconds, "Broken").replace("Square(side_length=2", "NoSuchShape(side_length=2");
}

const words = (n: number, topic: string) =>
  Array.from({ length: n }, (_, i) => (i % 6 === 0 ? topic : ["we", "see", "how", "the", "parts", "fit"][i % 6])).join(" ") + ".";

/** A short Hindi plan of template scenes (two sentences each, to test sentence timing). */
function hindiPlan(): Plan {
  const scene = (title: string, narration: string, components: Plan["scenes"][number]["components"]) => ({
    id: "x", title, goal: title, route: "scene.template" as const, narration, visual: title, components,
    caption: "", startState: "", endState: "", qa: "none" as const,
  });
  return {
    title: "भिन्नों को जोड़ना", summary: "हर बराबर करके भिन्न जोड़ना।", style: "भिन्न नीले रंग में।", qaFinal: false,
    scenes: [
      scene("भिन्नों को जोड़ना", "आज हम दो भिन्नों को जोड़ना सीखेंगे। पहले हम देखेंगे कि हर बराबर क्यों होने चाहिए।", [
        { type: "TitleCard", argsJson: JSON.stringify({ title: "भिन्नों को जोड़ना", subtitle: "CBSE कक्षा 7" }) },
      ]),
      scene("याद रखें", "हर बराबर करो, फिर अंश जोड़ो। यही नियम हमेशा काम करता है।", [
        { type: "TextBlock", argsJson: JSON.stringify({ text: "हर बराबर करो, फिर अंश जोड़ो।" }) },
      ]),
    ],
  };
}

export function makeFakeLlm(): FakeLlm & { calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const fake = (async (req) => {
    calls[req.task] = (calls[req.task] ?? 0) + 1;
    const p = req.prompt;
    const cls = /class (Scene_\w+)\((\w+)\)/.exec(p);
    const secs = Number(/begin_frame\(1, ([\d.]+)\)/.exec(p)?.[1] ?? 8);
    switch (req.task) {
      case "intake": {
        const brief: Brief = {
          title: "Adding fractions", topic: "Adding fractions with unlike denominators",
          goals: ["Add two fractions with different denominators"], mustCover: ["common denominator"],
          misconceptions: ["adding the denominators"], needsResearch: false,
          notes: p.includes("FAIL_PLAN") ? "FAIL_PLAN" : "",
          questions: p.includes("ANSWERS TO EARLIER QUESTIONS") || p.includes("LANGUAGE: Hindi")
            ? []
            : [{ id: "q1", question: "Should the example use pizzas or chocolate bars?", options: ["Pizza", "Chocolate"] }],
        };
        return brief;
      }
      case "plan": {
        if (p.includes("FAIL_PLAN")) throw new Error("fake: planning failed on purpose");
        if (p.includes("LANGUAGE: Hindi")) return hindiPlan();
        const plan: Plan = {
          title: "Adding fractions", summary: "Why denominators must match, then a worked example.", style: "Fractions in BLUE.",
          qaFinal: true,
          scenes: [
            { id: "x", title: "Adding fractions", goal: "Meet the question", route: "scene.template",
              narration: words(14, "fractions"), visual: "Title card",
              components: [{ type: "TitleCard", argsJson: JSON.stringify({ title: "Adding fractions", subtitle: "CBSE Class 7" }) }],
              caption: "", startState: "", endState: "", qa: "none" },
            { id: "x", title: "Equal parts", goal: "See why parts must match", route: "scene.math",
              narration: words(16, "denominators"), visual: "A rotating square", components: [],
              caption: "", startState: "", endState: "", qa: "full" },
            { id: "x", title: "The worked example", goal: "Add one half and one third", route: "scene.graph",
              narration: words(16, "example"), visual: "Steps", components: [],
              caption: "", startState: "", endState: "", qa: "full" },
            { id: "x", title: "Recap", goal: "Remember the rule", route: "scene.template",
              narration: words(12, "recap"), visual: "Bullets",
              components: [{ type: "BulletList", argsJson: JSON.stringify({ items: ["Match the denominators", "Add the numerators"] }) }],
              caption: "Same size parts first", startState: "", endState: "", qa: "full" },
          ],
        };
        return plan;
      }
      case "scene": {
        if (!cls) throw new Error("fake: no class name in the scene prompt");
        const title = /Title \(Header in the TITLE zone\): (.*)/.exec(p)?.[1] ?? "Scene";
        if (cls[1] === "Scene_s2" || cls[1] === "Scene_s3") return brokenScene(cls[1]!, cls[2]!, secs);
        return goodScene(cls[1]!, cls[2]!, secs, title);
      }
      case "fix":
      case "fix_expert": {
        if (!cls) throw new Error("fake: no class name in the fix prompt");
        if (cls[1] === "Scene_s3") return brokenScene(cls[1]!, cls[2]!, secs);
        return goodScene(cls[1]!, cls[2]!, secs, "Fixed");
      }
      case "qa": {
        if (req.schema && "shape" in req.schema && "score" in (req.schema as { shape: object }).shape) {
          return { score: 4, findings: ["fake review"] };
        }
        const v: QaVerdict = { verdict: "ok", findings: [] };
        return v;
      }
      case "supervisor": {
        const scene = /SCENE (s\w+) \(route/.exec(p)?.[1] ?? "s3";
        const patch: SupervisorPatch = {
          reason: "The custom script keeps failing; a worked equation shows the same idea.",
          actions: [{
            type: "reroute_scene", scene, route: "scene.template", narration: "", into: [],
            changes: 'StepEquation {"steps": ["\\\\frac{1}{2}+\\\\frac{1}{3}", "=\\\\frac{3}{6}+\\\\frac{2}{6}", "=\\\\frac{5}{6}"]}',
          }],
        };
        return patch;
      }
      case "planedit": {
        const r: RefinePlan = {
          summary: "Longer recap.",
          edits: [{ type: "edit", scene: "s4", title: "Recap: the rule", goal: "", narration: words(18, "remember"), visual: "", route: "", notes: "" }],
        };
        return r;
      }
      case "research":
        return "- fake research notes";
      default:
        throw new Error(`fake: unexpected task ${req.task}`);
    }
  }) as FakeLlm & { calls: Record<string, number> };
  fake.calls = calls;
  return fake;
}
