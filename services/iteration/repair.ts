import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { generateJson } from "../llm/claude.js";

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
}

async function loadPromptTemplate(path: string): Promise<string> {
    return await readFile(path, "utf-8");
}

function defaultPromptPath(): string {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    return path.join(__dirname, "prompts", "repair.prompt.txt");
}

function fillTemplate(template: string, code: string, errorLog: string): string {
    return template
        .replaceAll("{{brokenCode}}", code)
        .replaceAll("{{errorLog}}", errorLog);
}

/** Fixes a Manim script that failed to render, given the render error log. */
export async function runRepairEngine(
    brokenCode: string,
    errorLog: string,
    options: RepairOptions = {}
): Promise<RepairOutput> {
    const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();
    const template = await loadPromptTemplate(promptTemplatePath);
    const prompt = fillTemplate(template, brokenCode, errorLog);

    console.log("[RepairEngine] Attempting to fix code with Claude...");

    return await generateJson({
        prompt,
        schema: RepairOutputSchema,
        model: options.model,
        task: "repair"
    });
}
