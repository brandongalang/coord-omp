import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

/**
 * coord-omp — contracts & supervision for omp subagents.
 *
 * Components (see SPEC.md):
 *  1. coord_task  — schema-enforced, contract-carrying spawn tool
 *  2. tripwires   — scope-breach + churn drift detection (warn-first)
 *  3. scorecard   — computed audit block on child completion
 *  4. coord_ask   — blocking child→parent clarification + gates
 *  5. audit log   — per-lineage event JSONL + /coord log
 */
export default function coordOmp(pi: ExtensionAPI): void {
  pi.setLabel("coord-omp");

  pi.on("session_start", async (_event, ctx) => {
    // TODO(v0 step 1): register session on the module bus, detect lineage,
    // open the events JSONL, seed the self-contract.
    if (ctx.hasUI) {
      ctx.ui.notify("coord-omp loaded (skeleton)", "info");
    }
  });
}
