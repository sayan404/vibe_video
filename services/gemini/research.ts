import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateText } from "../llm/claude.js";
import { z } from "zod";
import { CurriculumSchema, curriculumContext } from "../curriculum/curriculum.js";

/**
 * Phase 1: Topic Research Engine (Claude)
 *
 * Contract:
 * - Input and output are strictly validated at runtime using Zod.
 * - Model output must be STRICT JSON only (no markdown).
 * - No visuals / no animation ideas / no Manim / no assumptions beyond provided inputs.
 */

export const TopicResearchInputSchema = z
  .object({
    topic: z.string().min(1),
    targetAudience: z.enum(["beginner", "intermediate", "advanced"]),
    desiredDurationMinutes: z.number().finite().positive(),
    /** Board/class/subject the video is for; absent on runs created before milestone 4. */
    curriculum: CurriculumSchema.optional()
  })
  .strict();

export type TopicResearchInput = z.infer<typeof TopicResearchInputSchema>;

export const TopicResearchOutputSchema = z
  .object({
    topicSummary: z.string().min(1),
    learningObjectives: z.array(z.string().min(1)),
    prerequisites: z.array(z.string().min(1)),
    coreConcepts: z.array(
      z
        .object({
          name: z.string().min(1),
          explanation: z.string().min(1),
          importance: z.string().min(1)
        })
        .strict()
    ),
    commonMisconceptions: z.array(z.string().min(1)),
    realWorldIntuition: z.string().min(1),
    recommendedFlow: z.array(z.string().min(1))
  })
  .strict();

export type TopicResearchOutput = z.infer<typeof TopicResearchOutputSchema>;

export interface TopicResearchOptions {
  /**
   * Claude model override; defaults to the task model in services/llm/claude.ts.
   */
  model?: string;
  /**
   * Absolute path to prompt template.
   * Defaults to the prompt file next to this module.
   */
  promptTemplatePath?: string;
  /**
   * Abort signal for request cancellation/timeouts (caller-owned).
   */
  signal?: AbortSignal;
}

function fillTemplate(template: string, input: TopicResearchInput): string {
  return template
    .replaceAll("{{topic}}", input.topic)
    .replaceAll("{{targetAudience}}", input.targetAudience)
    .replaceAll("{{desiredDurationMinutes}}", String(input.desiredDurationMinutes))
    .replaceAll("{{curriculumContext}}", curriculumContext(input.curriculum) || "(general audience, no specific curriculum)");
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  // Remove leading ```lang? and trailing ```
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
}

function parseStrictJson(text: string): unknown {
  const cleaned = stripCodeFences(text);
  return JSON.parse(cleaned);
}

async function loadPromptTemplate(path: string): Promise<string> {
  return await readFile(path, "utf-8");
}

function defaultPromptPath(): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  return path.join(__dirname, "prompts", "research.prompt.txt");
}

/**
 * Runs topic research with Claude and returns a validated result.
 *
 * Environment variables:
 * - ANTHROPIC_API_KEY (or an `ant auth login` profile)
 * - VV_CLAUDE_MODEL_RESEARCH: optional model override (see services/llm/claude.ts)
 */
export async function runTopicResearch(
  rawInput: unknown,
  options: TopicResearchOptions = {}
): Promise<TopicResearchOutput> {
  const input = TopicResearchInputSchema.parse(rawInput);

  const promptTemplatePath = options.promptTemplatePath ?? defaultPromptPath();
  const template = await loadPromptTemplate(promptTemplatePath);
  const prompt = fillTemplate(template, input);

  const modelText = await generateText({
    prompt,
    model: options.model,
    task: "research"
  });

  const parsed = parseStrictJson(modelText);
  return TopicResearchOutputSchema.parse(parsed);
}

