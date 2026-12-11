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

let sceneCached: string | null = null;

/**
 * Guide for planned runs (milestone 5), where every scene is its own one-frame script:
 * the one-scene contract, the shared sections 2-7 of the main guide, and the route
 * notes. Byte-identical across runs, so it is cached as the system prompt.
 */
export function sceneKnowledge(): string {
  if (sceneCached === null) {
    const read = (f: string) => readFileSync(path.join(__dirname, f), "utf-8").replace(/\r\n/g, "\n").trim();
    const shared = manimKnowledge().split("\n## 2. ")[1];
    if (!shared) throw new Error("manim-knowledge.md has no section 2");
    sceneCached = `${read("scene-contract.md")}\n\n## 2. ${shared.trim()}\n\n${read("scene-routes.md")}\n`;
  }
  return sceneCached;
}

/** Component names the guide documents (checked against the Python package in tests). */
export function documentedComponents(): string[] {
  const section = manimKnowledge().split("## 5. Components")[1]?.split("## 6.")[0] ?? "";
  return [...section.matchAll(/^- `([A-Z]\w+)\(/gm)].map((m) => m[1]!);
}
