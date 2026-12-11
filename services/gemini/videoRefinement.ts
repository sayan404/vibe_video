import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateText, type ClaudeImage } from "../llm/claude.js";
import { prepareScriptForRender } from "../utils/manim.js";
import { manimKnowledge } from "../knowledge/index.js";
import { sampleFrames } from "../utils/videoFrames.js";

export interface RefinementOptions {
    /** Claude model override; defaults to the task model in services/llm/claude.ts. */
    model?: string;
    /** Stills sampled from the current render as visual context (default 8). */
    frameCount?: number;
    /** Curriculum/audience block (see services/curriculum). */
    context?: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROMPT_PATH = path.join(__dirname, "prompts", "videoRefinement.prompt.txt");

/** Phase 8: applies a user's natural-language edit request to the Manim script. */
export async function runVideoRefinement(
    currentCode: string,
    userPrompt: string,
    storyboard: any,
    videoPath?: string,
    lastError?: string,
    options: RefinementOptions = {}
): Promise<string> {
    const template = await readFile(PROMPT_PATH, "utf-8");
    const errorContext = lastError
        ? `\nPREVIOUS ERROR (Please fix this in the modified code):\n\`\`\`\n${lastError}\n\`\`\`\n`
        : "";

    // Function replacers so "$" sequences in code/prompts are inserted literally.
    const fullTextPrompt = template
        .replace("{{currentCode}}", () => currentCode)
        .replace("{{userPrompt}}", () => userPrompt)
        .replace("{{storyboardJson}}", () => JSON.stringify(storyboard, null, 2))
        .replace("{{lastError}}", () => errorContext)
        .replace("{{curriculumContext}}", () => options.context ?? "");

    console.log(`[VideoRefinement] Prompting Claude for changes: "${userPrompt}"`);

    // Claude takes images, not video: send still frames of the current render.
    let images: ClaudeImage[] = [];
    if (videoPath) {
        try {
            images = await sampleFrames(videoPath, options.frameCount ?? 8);
            console.log(`[VideoRefinement] Attached ${images.length} frame(s) from ${videoPath}`);
        } catch (e) {
            console.warn(`[VideoRefinement] Could not sample frames from ${videoPath}; proceeding with text only.`, e);
        }
    }

    let modelText = await generateText({
        cachedSystem: manimKnowledge(),
        prompt: fullTextPrompt,
        images,
        model: options.model,
        task: "refinement"
    });

    // Strip code fences if the model ignored the instructions
    if (modelText.startsWith("```")) {
        modelText = modelText.replace(/^```[a-zA-Z0-9_-]*\s*/m, "").replace(/```$/m, "").trim();
    }

    return prepareScriptForRender(modelText);
}
