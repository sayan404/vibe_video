import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The scene authoring guide shared by codegen, repair and refinement. It is sent as
 * the cached system prompt, so it must stay byte-identical between calls (no
 * per-run text in it): runs that call the same model within the cache lifetime pay
 * the cache-read price for it.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KNOWLEDGE_PATH = path.join(__dirname, "manim-knowledge.md");

let cached: string | null = null;

export function manimKnowledge(): string {
  cached ??= readFileSync(KNOWLEDGE_PATH, "utf-8").replace(/\r\n/g, "\n");
  return cached;
}

/** Component names the guide documents (checked against the Python package in tests). */
export function documentedComponents(): string[] {
  const section = manimKnowledge().split("## 5. Components")[1]?.split("## 6.")[0] ?? "";
  return [...section.matchAll(/^- `([A-Z]\w+)\(/gm)].map((m) => m[1]!);
}
