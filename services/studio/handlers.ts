import { fakeLlmActive } from "../llm/claude.js";
import type { NodeHandler } from "../orchestrator/executor.js";
import { getRunRow } from "./db.js";
import type { StepRoute } from "./registry.js";
import { assembleStep, deliverStep, qaFinalStep } from "./steps/deliver.js";
import { intakeStep, planStep, researchStep } from "./steps/planning.js";
import { refineStep } from "./steps/refine.js";
import { buildStep, checkStep, degradeStep, fixStep, narrateStep, qaStep, renderStep } from "./steps/scene.js";
import { superviseStep } from "./steps/supervise.js";

const STEPS: Record<StepRoute, NodeHandler> = {
  intake: intakeStep,
  research: researchStep,
  plan: planStep,
  narrate: narrateStep,
  build: buildStep,
  check: checkStep,
  fix: fixStep,
  render: renderStep,
  qa: qaStep,
  supervise: superviseStep,
  degrade: degradeStep,
  assemble: assembleStep,
  qafinal: qaFinalStep,
  deliver: deliverStep,
  refine: refineStep,
};

/**
 * A worker with the fake AI only runs test runs, and a real worker never runs them,
 * so a dev server running alongside the end-to-end test spends nothing on it.
 */
function guarded(handler: NodeHandler): NodeHandler {
  return async (node) => {
    const row = await getRunRow(node.runId);
    const testRun = Boolean((row.input as { fakeAi?: boolean } | null)?.fakeAi);
    if (testRun !== fakeLlmActive()) {
      throw new Error(`Service temporarily unavailable: ${testRun ? "a test run" : "a real run"} is left for another worker.`);
    }
    return await handler(node);
  };
}

/** Handler per step route of planned runs (milestone 5). */
export const STUDIO_HANDLERS: Record<StepRoute, NodeHandler> = Object.fromEntries(
  Object.entries(STEPS).map(([route, h]) => [route, guarded(h)])
) as Record<StepRoute, NodeHandler>;
