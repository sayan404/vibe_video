import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { generateJson } from "../llm/claude.js";
import { manimKnowledge } from "../knowledge/index.js";
import { prepareScriptForRender } from "../utils/manim.js";

export const RepairOutputSchema = z
    .object({
        fixedCode: z.string().min(1),
        explanation: z.string()
    })
    .strict();

export type RepairOutput = z.infer<typeof RepairOutputSchema>;

export interface RepairOptions {
    /** Claude model override; defaults to the task model in services/llm/claude.ts. */
    model?: string;
    promptTemplatePath?: string;
    /** Log label (e.g. "repair-error-2", "repair-quality-1"). */
    label?: string;
}

async function loadPromptTemplate(p: string): Promise<string> {
    return await readFile(p, "utf-8");
}

function defaultPromptPath(): string {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    return path.join(__dirname, "prompts", "repair.prompt.txt");
}

function withLineNumbers(code: string): string {
    const lines = code.split(/\r?\n/);
    const width = String(lines.length).length;
    return lines.map((l, i) => `${String(i + 1).padStart(width, " ")} | ${l}`).join("\n");
}

/** Strips "  12 | " prefixes if the model copied the numbered listing back. */
export function stripLineNumbers(code: string): string {
    const lines = code.split(/\r?\n/);
    const numbered = lines.filter((l) => /^\s*\d+ \| /.test(l)).length;
    if (numbered < lines.length * 0.8) return code;
    return lines.map((l) => l.replace(/^\s*\d+ \| /, "")).join("\n");
}

function fillTemplate(template: string, code: string, errorLog: string): string {
    return template
        .replaceAll("{{brokenCode}}", () => withLineNumbers(code))
        .replaceAll("{{errorLog}}", () => errorLog);
}

/**
 * Fixes a Manim script given what went wrong: a dry-run probe report (lint/runtime
 * errors, layout and timing problems) or a render error log. The scene authoring
 * guide goes in as the cached system prompt.
 */
export async function runRepairEngine(
    brokenCode: string,
    errorLog: string,
    options: RepairOptions = {}
): Promise<RepairOutput> {
    const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();
    const template = await loadPromptTemplate(promptTemplatePath);
    const prompt = fillTemplate(template, brokenCode, errorLog);

    console.log(`[RepairEngine] Asking Claude to fix the script (${options.label ?? "repair"})...`);

    const out = await generateJson({
        cachedSystem: manimKnowledge(),
        prompt,
        schema: RepairOutputSchema,
        model: options.model,
        task: "repair",
        label: options.label
    });
    return { ...out, fixedCode: prepareScriptForRender(stripLineNumbers(out.fixedCode)) };
}
