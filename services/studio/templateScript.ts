import { sceneClassName } from "./paths.js";
import { parseArgsJson, TEMPLATE_TYPES, type PlannedComponent } from "./schemas.js";

/**
 * Writes scene.template scripts (and degraded title cards): a TemplateScene subclass
 * whose SPEC is a Python literal. No AI involved; TemplateScene builds and times
 * everything (python/manim_renderer/vv_components/template.py).
 */

/** Arguments of each component, for the planner prompt. */
export const COMPONENT_ARGS: Record<(typeof TEMPLATE_TYPES)[number], string> = {
  TitleCard: '{"title": str, "subtitle": str}',
  BulletList: '{"items": [str, ...]}  (2-5 short points)',
  TextBlock: '{"text": str}  (1-3 sentences)',
  StepEquation: '{"steps": [latex, ...], "notes": [str, ...]}  (2-5 lines of a worked solution; notes optional)',
  FormulaBox: '{"formula": latex, "title": str}',
  NumberLineDiagram: '{"x_range": [min, max, step], "marks": [{"x": n, "label": str}], "jumps": [{"a": n, "b": n, "label": str}]}',
  FractionBar: '{"numerator": int, "denominator": int, "shade": int, "split": int}  (shade k parts; split each part into n)',
  LabeledTriangle: '{"points": [[x,y],[x,y],[x,y]], "labels": [str,str,str], "side_labels": [str,str,str], "right_angle_at": 0|1|2, "angle_labels": {"1": latex}}',
  FunctionGraph: '{"expr": "x**2 - 2*x" (Python syntax with x, sin, cos, sqrt, exp, log, pi), "x_range": [a,b,step], "y_range": [a,b,step], "label": latex, "tangent": {"from": x0, "to": x1}}',
  FreeBodyDiagram: '{"forces": [{"label": str, "dx": n, "dy": n}], "body_label": str}  (dx, dy: arrow length in units, about 1-2.5)',
  LensRayDiagram: '{"focal_length": n, "object_distance": n, "object_height": n, "kind": "convex"|"concave"}',
  RefractionDiagram: '{"incidence_deg": n, "n1": n, "n2": n, "media": [str, str]}',
  CodeWalkthrough: '{"code": str, "language": "python", "steps": [[first_line, last_line], ...]}  (at most 12 lines)',
};

export function componentCatalog(): string {
  return Object.entries(COMPONENT_ARGS).map(([k, v]) => `- ${k}: ${v}`).join("\n");
}

/** Python literal for a JSON-like value (strings via JSON escaping, which Python accepts). */
export function pyLiteral(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "None";
  if (typeof v === "string") {
    // Every escape JSON.stringify emits (\n, \", \\, \uXXXX) means the same in Python.
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(pyLiteral).join(", ")}]`;
  if (typeof v === "object") {
    return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${JSON.stringify(k)}: ${pyLiteral(x)}`).join(", ")}}`;
  }
  return "None";
}

export interface TemplateSpec {
  title: string;
  seconds: number;
  items: Array<{ type: string; args: Record<string, unknown>; fallback?: string }>;
  caption?: string;
}

export function templateSpec(o: {
  title: string; seconds: number; components: PlannedComponent[]; caption?: string; fallbackText?: string;
}): TemplateSpec {
  const items = o.components.slice(0, 2).map((c) => ({
    type: c.type,
    args: parseArgsJson(c.argsJson),
    fallback: o.fallbackText,
  }));
  return { title: o.title, seconds: Math.round(o.seconds * 100) / 100, items, caption: o.caption || undefined };
}

export function templateScript(sceneId: string, spec: TemplateSpec): string {
  const clean = { ...spec, caption: spec.caption ?? null };
  return [
    "from manim import *",
    "from vv_components import *",
    "",
    "",
    `class ${sceneClassName(sceneId)}(TemplateScene):`,
    // The renderer reads the frame title from this comment and the duration from SPEC.
    `    # Frame 1: ${spec.title.replace(/[\r\n]+/g, " ")}`,
    `    SPEC = ${pyLiteral(clean)}`,
    "",
  ].join("\n");
}

/** The degraded fallback: the scene's title and its narration's key sentence as text. */
export function titleCardScript(sceneId: string, title: string, seconds: number, narration: string): string {
  const firstSentence = narration.split(/(?<=[.!?])\s+/)[0] ?? narration;
  return templateScript(sceneId, {
    title,
    seconds,
    items: [{ type: "TextBlock", args: { text: firstSentence.slice(0, 220) } }],
  });
}
