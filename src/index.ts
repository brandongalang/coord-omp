import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { getBus, type SessionHandle } from "./bus.js";
import {
  CONTRACT_TEMPLATE,
  describeContract,
  isParseError,
  parseContract,
  pathInScope,
} from "./contract.js";
import {
  GOAL_TEMPLATE,
  judgeObjective,
  loadGoalGateConfig,
  precheckObjective,
  saveGoalGateModel,
  type GoalGateConfig,
} from "./goal-gate.js";
import { resolveSelf } from "./identity.js";

/**
 * coord-omp — contracts & supervision for omp subagents. See SPEC.md.
 *
 * Components:
 *  1. contracts  — enforced ```coord-contract blocks on every task spawn
 *  2. tripwires  — scope-breach + churn drift detection (warn-first)
 *  3. scorecard  — computed audit block appended to child completion
 *  4. coord_ask  — blocking child→parent clarification + gates
 *  5. audit log  — per-lineage event JSONL + /coord log
 */

const CHURN_EDIT_THRESHOLD = 4;
const CHURN_FAIL_STREAK = 3;
const DEFAULT_ASK_TIMEOUT_MIN = 10;
const USER_AGENT_DIR = join(homedir(), ".omp", "agent");

export default function coordOmp(pi: ExtensionAPI): void {
  pi.setLabel("coord-omp");
  const bus = getBus();
  const z = pi.zod;

  /** This session's bus handle; set at session_start. */
  let handle: SessionHandle | undefined;
  /** Latest event context, for UI notifications outside event scope. */
  let lastCtx: ExtensionContext | undefined;
  let guidanceInjected = false;
  let goalGateConfig: GoalGateConfig | undefined;
  /** Objectives already vetted by the create hook — skipped by the post-activation judge. */
  const gateJudgedObjectives = new Set<string>();

  // ---------------------------------------------------------------- lifecycle

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    const self = await resolveSelf(ctx);
    handle = {
      id: self.id,
      parentId: self.parentId,
      deliver: (text, deliverAs, triggerTurn) => {
        pi.sendMessage(
          { customType: "coord-message", content: text, display: true, details: undefined, attribution: undefined },
          { deliverAs, triggerTurn },
        );
      },
      notify: (text) => {
        if (lastCtx?.hasUI) lastCtx.ui.notify(text, "info");
      },
      pendingGates: new Set(),
      pendingWarnings: [],
      tripwires: { editCounts: new Map(), failStreak: 0, warnedPaths: new Set(), warnedChurn: new Set() },
      tripwireLog: [],
      askLog: [],
    };
    bus.registerSession(handle);
    try {
      bus.setEventFileDir(ctx.sessionManager.getArtifactsDir());
    } catch {
      // In-memory sessions may lack an artifacts dir; audit degrades to off.
    }
    bus.logEvent("session_registered", self.id, { matchedBy: self.matchedBy, cwd: ctx.cwd }, self.parentId);
  });

  pi.on("session_shutdown", async () => {
    if (!handle || handle.endedAt !== undefined) return;
    bus.endSession(handle.id);
    bus.logEvent("session_ended", handle.id, undefined, handle.parentId);

    // Scorecard fallback (spec verification item 3): async task completions
    // bypass the parent's `task` tool_result, so the result-stapling hook never
    // sees them. Deliver the computed scorecard as a follow-up custom message
    // to the parent at child end instead; whichever path runs first wins.
    if (handle.parentId !== undefined && handle.scorecardDelivered !== true) {
      const parent = bus.get(handle.parentId);
      if (parent !== undefined && parent.endedAt === undefined) {
        handle.scorecardDelivered = true;
        const card = [...scorecardHeader(parent), scorecardForKid(handle)].join("\n");
        parent.deliver(card, "followUp", false);
        bus.logEvent("scorecard", handle.id, { text: card, via: "followUp" }, handle.parentId);
      }
    }
  });

  // ------------------------------------------------- contract bind + guidance

  pi.on("before_agent_start", async (event, ctx) => {
    lastCtx = ctx;
    if (!handle) return;

    // Child: parse own charter out of the prompt (the contract travels in-band
    // inside the assignment). Bind once.
    if (handle.parentId !== undefined && handle.contract === undefined) {
      const parsed = parseContract(event.prompt);
      if (!isParseError(parsed)) {
        handle.contract = parsed;
        handle.pendingGates = new Set(parsed.gates);
        bus.logEvent("contract_bound", handle.id, { contract: describeContract(parsed) }, handle.parentId);
      }
    }

    // Parent/root: one-time guidance so the orchestrator knows the spawn rule
    // before its first task call. Zero cost in sessions that never spawn.
    if (handle.parentId === undefined && !guidanceInjected && pi.getActiveTools().includes("task")) {
      guidanceInjected = true;
      return {
        message: {
          customType: "coord-guidance",
          content: [
            "coord-omp is active. Every task spawn must embed a contract block in each assignment:",
            "",
            CONTRACT_TEMPLATE,
            "",
            "Spawns without a valid block are rejected. Subagents may park on coord_ask questions — answer them promptly with coord_answer(ask_id, reply). Scope/churn tripwires and a completion scorecard are automatic.",
            "When a goal is active, keep every subagent contract within the goal's boundaries.",
          ].join("\n"),
          display: false,
          details: undefined,
          attribution: undefined,
        },
      };
    }
    return;
  });

  // ------------------------------------------------------- tool_call: enforce

  pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
    lastCtx = ctx;
    if (!handle) return;

    // 1) Spawn enforcement: every task assignment must carry a valid contract.
    if (event.toolName === "task") {
      const problem = validateSpawnContracts(event.input as Record<string, unknown>);
      if (problem !== undefined) {
        bus.logEvent("spawn_blocked", handle.id, { problem });
        return {
          block: true,
          reason: [
            `coord-omp: spawn rejected — ${problem}.`,
            `Every task assignment must contain a fenced contract block:`,
            CONTRACT_TEMPLATE,
            `Re-issue the task call with a contract block inside each assignment.`,
          ].join("\n"),
        };
      }
      bus.logEvent("contract_recorded", handle.id, { count: spawnAssignments(event.input as Record<string, unknown>).length });
      return;
    }

    // 2) Goal gate: judge native goal create only.
    if (event.toolName === "goal") {
      const input = event.input as Record<string, unknown>;
      if (input.op !== "create") return;

      const config = getGoalGateConfig(ctx.cwd);
      if (config.mode === "off") return;

      const problem = precheckObjective(input.objective);
      if (problem !== undefined) {
        bus.logEvent("goal_blocked", handle.id, { problem, phase: "precheck" });
        return {
          block: true,
          reason: `${problem}\nRewrite the objective in this compact shape and call goal create again:\n${GOAL_TEMPLATE}`,
        };
      }

      const objective = (input.objective as string).trim();
      const model = resolveJudgeModel(ctx, config);
      if (model === undefined) {
        bus.logEvent("goal_gate_error", handle.id, { reason: "no judge model" });
        return;
      }

      let verdict: Awaited<ReturnType<typeof judgeObjective>>;
      try {
        verdict = await judgeObjective(objective, model, {
          apiKey: await ctx.modelRegistry.getApiKey(model),
          extraRubric: config.instructions,
        });
      } catch {
        // getApiKey (or anything host-side) throwing must fail open, not crash the hook.
        verdict = undefined;
      }
      if (verdict === undefined) {
        bus.logEvent("goal_gate_error", handle.id, { reason: "judge unavailable" });
        return;
      }
      gateJudgedObjectives.add(objective);

      if (verdict.verdict === "fail") {
        if (config.mode === "block") {
          bus.logEvent("goal_blocked", handle.id, { reasons: verdict.reasons, phase: "judge" });
          return {
            block: true,
            reason:
              `coord-omp goal gate: this objective does not meet the bar.\n` +
              verdict.reasons.map((r) => `- ${r}`).join("\n") +
              `\nRewrite the objective in this compact shape and call goal create again:\n${GOAL_TEMPLATE}`,
          };
        }
        if (config.mode === "warn") {
          handle.pendingWarnings.push(
            `Goal gate: the objective you just activated was judged weak: ${verdict.reasons.join("; ")}. Consider tightening it.`,
          );
          bus.logEvent("goal_blocked", handle.id, { reasons: verdict.reasons, phase: "judge", enforced: false });
        }
      }
      return;
    }

    // 3) Child-side enforcement: gates, then scope.
    const contract = handle.contract;
    if (contract === undefined) return;
    if (event.toolName !== "edit" && event.toolName !== "write") return;

    if (handle.pendingGates.size > 0) {
      bus.logEvent("gate_blocked", handle.id, { tool: event.toolName }, handle.parentId);
      return {
        block: true,
        reason:
          `coord-omp: your contract requires parent approval before the first write (gate: ${[...handle.pendingGates].join(",")}). ` +
          `Submit your plan via coord_ask(question: "GATE: <your plan>", gate: true) and wait for the answer.`,
      };
    }

    const path = extractPath(event.input as Record<string, unknown>);
    if (path === undefined || contract.scope_paths.length === 0) return;
    const rel = relative(ctx.cwd, path.startsWith("/") ? path : `${ctx.cwd}/${path}`);
    if (pathInScope(rel, contract.scope_paths)) return;

    if (contract.strict) {
      bus.logEvent("tripwire_scope", handle.id, { path: rel, strict: true }, handle.parentId);
      handle.tripwireLog.push({ kind: "scope(strict)", detail: rel });
      alertParent(`${handle.id} attempted an out-of-scope write (blocked): ${rel}`);
      return {
        block: true,
        reason: `coord-omp: ${rel} is outside your contract scope (${contract.scope_paths.join(", ")}) and the contract is strict. Return to your assigned scope, or ask your parent via coord_ask if the scope is wrong.`,
      };
    }

    if (!handle.tripwires.warnedPaths.has(rel)) {
      handle.tripwires.warnedPaths.add(rel);
      handle.tripwireLog.push({ kind: "scope", detail: rel });
      handle.pendingWarnings.push(
        `Scope tripwire: you are editing ${rel}, outside your contract scope (${contract.scope_paths.join(", ")}). Justify this against your deliverable ("${contract.deliverable}") or return to task. If the scope is wrong, coord_ask your parent.`,
      );
      bus.logEvent("tripwire_scope", handle.id, { path: rel, strict: false }, handle.parentId);
      alertParent(`${handle.id} is editing outside its scope: ${rel}`);
    }
    return;
  });

  // -------------------------------------------------- tool_result: churn + scorecard

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    lastCtx = ctx;
    if (!handle) return;

    // Churn: repeated edits of one file.
    if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
      const path = extractPath(event.input);
      if (path !== undefined) {
        const count = (handle.tripwires.editCounts.get(path) ?? 0) + 1;
        handle.tripwires.editCounts.set(path, count);
        if (count >= CHURN_EDIT_THRESHOLD && !handle.tripwires.warnedChurn.has(path)) {
          handle.tripwires.warnedChurn.add(path);
          handle.tripwireLog.push({ kind: "churn", detail: `${path} edited ${count}x` });
          handle.pendingWarnings.push(
            `Churn tripwire: ${path} has been edited ${count} times this session. If you are looping, step back — restate the problem, or coord_ask your parent.`,
          );
          bus.logEvent("tripwire_churn", handle.id, { path, count }, handle.parentId);
          alertParent(`${handle.id} churn: ${path} edited ${count}x`);
        }
      }
    }

    // Churn: consecutive failing bash commands.
    if (event.toolName === "bash") {
      handle.tripwires.failStreak = event.isError ? handle.tripwires.failStreak + 1 : 0;
      if (handle.tripwires.failStreak >= CHURN_FAIL_STREAK && !handle.tripwires.warnedChurn.has("bash")) {
        handle.tripwires.warnedChurn.add("bash");
        handle.tripwireLog.push({ kind: "churn", detail: `${handle.tripwires.failStreak} consecutive failing commands` });
        handle.pendingWarnings.push(
          `Churn tripwire: ${handle.tripwires.failStreak} consecutive commands failed. Re-read the errors carefully before retrying; consider coord_ask if blocked on something outside your scope.`,
        );
        bus.logEvent("tripwire_churn", handle.id, { failStreak: handle.tripwires.failStreak }, handle.parentId);
      }
    }

    // Scorecard: append the computed audit block to the spawn tool's result.
    if (event.toolName === "task") {
      const kids = bus.children(handle.id);
      if (kids.length > 0) {
        const scorecard = ["", ...scorecardHeader(handle), ...kids.map((kid) => scorecardForKid(kid))].join("\n");
        for (const kid of kids) kid.scorecardDelivered = true;
        bus.logEvent("scorecard", handle.id, { text: scorecard, via: "tool_result" });
        return { content: [...event.content, { type: "text" as const, text: scorecard }] };
      }
    }
    return;
  });

  // ------------------------------------------------------- goal_updated

  pi.on("goal_updated", async (event, ctx) => {
    lastCtx = ctx;
    if (!handle) return;
    if (event.goal !== null) {
      handle.goal = { objective: event.goal.objective, status: event.goal.status };
      bus.logEvent(
        "goal_updated",
        handle.id,
        { objective: event.goal.objective.slice(0, 120), status: event.goal.status },
        handle.parentId,
      );
      // Post-activation judge: user-set goals (TUI `/goal <objective>`) reach the
      // runtime without a tool call, so the create hook never sees them. Judge
      // asynchronously and warn — an already-active goal cannot be blocked.
      if (event.goal.status === "active" && !gateJudgedObjectives.has(event.goal.objective.trim())) {
        const objective = event.goal.objective.trim();
        gateJudgedObjectives.add(objective);
        const config = getGoalGateConfig(ctx.cwd);
        if (config.mode !== "off" && precheckObjective(objective) === undefined) {
          const sessionHandle = handle;
          const model = resolveJudgeModel(ctx, config);
          if (model === undefined) {
            bus.logEvent("goal_gate_error", sessionHandle.id, { reason: "no judge model" });
          } else {
            void (async () => {
              try {
                const verdict = await judgeObjective(objective, model, {
                  apiKey: await ctx.modelRegistry.getApiKey(model),
                  extraRubric: config.instructions,
                });
                if (verdict === undefined) {
                  bus.logEvent("goal_gate_error", sessionHandle.id, { reason: "judge unavailable" });
                  return;
                }
                if (verdict.verdict === "fail") {
                  sessionHandle.pendingWarnings.push(
                    `Goal gate: the active goal was judged weak: ${verdict.reasons.join("; ")}. ` +
                      `Recommend the user tighten it toward this shape before relying on it:\n${GOAL_TEMPLATE}`,
                  );
                  sessionHandle.notify?.(`coord: active goal judged weak — ${verdict.reasons[0] ?? ""}`);
                  bus.logEvent("goal_blocked", sessionHandle.id, {
                    reasons: verdict.reasons,
                    phase: "post-activation",
                    enforced: false,
                  });
                }
              } catch {
                bus.logEvent("goal_gate_error", sessionHandle.id, { reason: "post-activation judge failed" });
              }
            })();
          }
        }
      }
    } else {
      delete handle.goal;
      bus.logEvent("goal_updated", handle.id, { cleared: true }, handle.parentId);
    }
  });

  // ------------------------------------------------- context: warning delivery

  pi.on("context", async (event, ctx) => {
    lastCtx = ctx;
    if (!handle || handle.pendingWarnings.length === 0) return;
    const warnings = handle.pendingWarnings.splice(0);
    const text = [
      "<coordination>",
      ...warnings.map((w) => `<notice from="coord-omp supervisor">${w}</notice>`),
      "<note>These notices are from the coord-omp supervision layer, not from your human operator.</note>",
      "</coordination>",
    ].join("\n");
    // Ephemeral, first-position-adjacent: appended for THIS LLM call only.
    const injected = {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    } as unknown as (typeof event.messages)[number];
    return { messages: [...event.messages, injected] };
  });

  // --------------------------------------------------------------- tools

  pi.registerTool({
    name: "coord_ask",
    label: "Ask parent (blocking)",
    description:
      "Ask your parent agent a clarifying question and WAIT for the answer (or timeout). Use when genuinely ambiguous requirements would otherwise force a guess. With gate: true, submits your plan for gate approval.",
    parameters: z.object({
      question: z.string().describe("The question, with enough context for the parent to answer without re-reading your work."),
      timeout_minutes: z.number().optional().describe(`Minutes to wait before proceeding without an answer. Default ${DEFAULT_ASK_TIMEOUT_MIN}.`),
      gate: z.boolean().optional().describe("True when submitting a plan for gate approval."),
    }) as never,
    approval: "read",
    async execute(_toolCallId, params, signal) {
      const { question, timeout_minutes, gate } = params as { question: string; timeout_minutes?: number; gate?: boolean };
      if (!handle) return textResult("coord-omp: session not registered; proceed with your best judgment.");
      const timeoutMs = Math.max(0.1, timeout_minutes ?? DEFAULT_ASK_TIMEOUT_MIN) * 60_000;
      const { answer } = bus.postAsk(handle.id, question, gate === true, timeoutMs, signal);
      const reply = await answer;
      if (reply !== undefined) {
        return textResult(`Answer from ${handle.parentId ?? "parent"}: ${reply}`);
      }
      return textResult(
        `No answer within ${Math.round(timeoutMs / 60_000)} minutes. Proceed with your stated assumption and flag it prominently in your final report.` +
          (gate === true ? " Gate remains unapproved — do NOT write; wrap up with a plan-only report." : ""),
      );
    },
  });

  pi.registerTool({
    name: "coord_answer",
    label: "Answer a subagent ask",
    description: "Answer a parked subagent question by ask id. The subagent resumes with your reply as its tool result.",
    parameters: z.object({
      ask_id: z.string().describe('The ask id, e.g. "ask-3".'),
      reply: z.string().describe("Your answer."),
    }) as never,
    approval: "read",
    async execute(_toolCallId, params) {
      const { ask_id, reply } = params as { ask_id: string; reply: string };
      const ok = bus.settleAsk(ask_id, reply, "answer");
      return textResult(ok ? `Answered ${ask_id}.` : `${ask_id} not found or already settled (it may have timed out).`);
    },
  });

  pi.registerTool({
    name: "coord_peek",
    label: "Peek at lineage state",
    description: "Inspect live agents, their contracts, tripwires, and pending asks in this process.",
    parameters: z.object({}) as never,
    approval: "read",
    async execute() {
      return textResult(renderBoard());
    },
  });

  // --------------------------------------------------------------- /coord

  pi.registerCommand("coord", {
    description: "coord-omp board. Usage: /coord [log | answer <ask-id> <reply> | steer <agent-id> <message> | goalmodel]",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (trimmed.startsWith("answer ")) {
        const rest = trimmed.slice("answer ".length).trim();
        const space = rest.indexOf(" ");
        if (space === -1) return ctx.ui.notify("usage: /coord answer <ask-id> <reply>", "warning");
        const ok = bus.settleAsk(rest.slice(0, space), `${rest.slice(space + 1)} (answered by human operator)`, "answer");
        return ctx.ui.notify(ok ? "answered" : "ask not found / already settled", ok ? "info" : "warning");
      }
      if (trimmed.startsWith("steer ")) {
        const rest = trimmed.slice("steer ".length).trim();
        const space = rest.indexOf(" ");
        if (space === -1) return ctx.ui.notify("usage: /coord steer <agent-id> <message>", "warning");
        const target = bus.get(rest.slice(0, space));
        if (!target) return ctx.ui.notify("unknown agent id", "warning");
        target.deliver(
          `<coordination><steer from="human operator">${rest.slice(space + 1)}</steer></coordination>`,
          "steer",
          false,
        );
        bus.logEvent("steer", target.id, { by: "human" });
        return ctx.ui.notify(`steered ${target.id}`, "info");
      }
      if (trimmed === "goalmodel") {
        // 16.x facade when present; pre-16 hosts fall back to the raw registry.
        const query = (ctx as Partial<ExtensionContext>).models;
        const models = query !== undefined ? query.list() : ctx.modelRegistry.getAvailable();
        const options = models.map((m: Model<Api>) => ({
          label: `${m.provider}/${m.id}`,
          description: m.name !== m.id ? m.name : undefined,
        }));
        const selected = await ctx.ui.select("Goal gate judge model", options);
        if (selected === undefined) return ctx.ui.notify("nothing changed", "info");
        saveGoalGateModel(selected, USER_AGENT_DIR);
        goalGateConfig = undefined;
        return ctx.ui.notify(`goal gate judge set: ${selected}`, "info");
      }
      if (trimmed === "log") {
        const file = bus.getEventFile();
        if (file === undefined) return ctx.ui.notify("no events logged yet", "info");
        let tail: string;
        try {
          const lines = readFileSync(file, "utf8").trimEnd().split("\n");
          tail = lines.slice(-25).join("\n");
        } catch {
          return ctx.ui.notify(`no events yet (${file})`, "info");
        }
        return ctx.ui.notify(`events (last 25) — full log: ${file}\n${tail}`, "info");
      }
      return ctx.ui.notify(renderBoard(), "info");
    },
  });

  // --------------------------------------------------------------- helpers

  function alertParent(summary: string): void {
    if (!handle?.parentId) return;
    const parent = bus.get(handle.parentId);
    if (!parent) return;
    parent.pendingWarnings.push(`Tripwire from ${handle.id}: ${summary}`);
    parent.notify?.(`coord: ${summary}`);
  }

  function getGoalGateConfig(cwd: string): GoalGateConfig {
    goalGateConfig ??= loadGoalGateConfig(cwd, USER_AGENT_DIR);
    return goalGateConfig;
  }

  function renderBoard(): string {
    const lines: string[] = ["coord-omp board"];
    for (const s of bus.sessions.values()) {
      const status = s.endedAt !== undefined ? "ended" : "live";
      const contract = s.contract !== undefined ? describeContract(s.contract) : "(no contract)";
      lines.push(
        `- ${s.id}${s.parentId !== undefined ? ` (parent: ${s.parentId})` : ""} [${status}] — ${contract}` +
          (s.tripwireLog.length > 0 ? ` — tripwires: ${s.tripwireLog.map((t) => t.kind).join(", ")}` : "") +
          (s.pendingGates.size > 0 ? ` — GATE PENDING` : "") +
          (s.goal !== undefined ? ` — goal[${s.goal.status}]: ${s.goal.objective.slice(0, 60)}` : ""),
      );
    }
    const pending = bus.pendingAsks();
    if (pending.length > 0) {
      lines.push("pending asks:");
      for (const a of pending) lines.push(`- ${a.id} from ${a.from}${a.gate ? " (gate)" : ""}: ${a.body.slice(0, 100)}`);
    }
    return lines.join("\n");
  }

}

function scorecardHeader(recipient: SessionHandle | undefined): string[] {
  const lines = ["--- coord-omp scorecard (computed, not self-reported) ---"];
  if (recipient?.goal !== undefined) {
    lines.push(`goal: ${recipient.goal.status} — ${recipient.goal.objective.slice(0, 100)}`);
  }
  return lines;
}

/** One kid's computed scorecard section; shared by the tool_result staple and the shutdown fallback. */
function scorecardForKid(kid: SessionHandle): string {
  const lines: string[] = [];
  lines.push(`agent ${kid.id}:`);
  lines.push(`  contract: ${kid.contract !== undefined ? describeContract(kid.contract) : "NOT BOUND (unmeasurable)"}`);
  lines.push(`  tripwires: ${kid.tripwireLog.length === 0 ? "none" : kid.tripwireLog.map((t) => `${t.kind}: ${t.detail}`).join("; ")}`);
  const asks = kid.askLog;
  lines.push(
    `  asks: ${asks.length === 0 ? "none" : asks.map((a) => `${a.answered ? `answered in ${Math.round((a.latencyMs ?? 0) / 1000)}s` : "UNANSWERED"} — ${a.body.slice(0, 60)}`).join("; ")}`,
  );
  if (kid.pendingGates.size > 0) lines.push(`  gate: NEVER APPROVED — treat any writes as unauthorized`);
  const files = [...kid.tripwires.editCounts.keys()];
  if (files.length > 0 && kid.contract !== undefined && kid.contract.scope_paths.length > 0) {
    const outside = files.filter((f) => !pathInScope(f, kid.contract?.scope_paths ?? []));
    lines.push(`  scope adherence: ${files.length - outside.length}/${files.length} touched files in scope`);
  }
  return lines.join("\n");
}

// -------------------------------------------------------------- pure helpers

function textResult(text: string): { content: Array<{ type: "text"; text: string }>; details: undefined } {
  return { content: [{ type: "text", text }], details: undefined };
}

function extractPath(input: Record<string, unknown>): string | undefined {
  const candidate = input.path ?? input.file_path ?? input.filePath;
  return typeof candidate === "string" ? candidate : undefined;
}

function spawnAssignments(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof input.assignment === "string") out.push(input.assignment);
  if (Array.isArray(input.tasks)) {
    for (const item of input.tasks) {
      if (item !== null && typeof item === "object" && typeof (item as Record<string, unknown>).assignment === "string") {
        out.push((item as Record<string, unknown>).assignment as string);
      }
    }
  }
  return out;
}

/**
 * Judge model chain: config selector → `goalGate` role alias → `smol` role → session model.
 * The `ctx.models` facade only exists on omp ≥ 16; older hosts (15.x) fall back to a
 * direct registry lookup of the config selector, then the session model. Never throws —
 * a missing API must degrade to fail-open, not crash the extension.
 */
function resolveJudgeModel(ctx: ExtensionContext, config: GoalGateConfig) {
  const specs = [config.model, "goalGate", "smol"].filter((s): s is string => s !== undefined && s.length > 0);

  const query = (ctx as Partial<ExtensionContext>).models;
  if (query !== undefined) {
    for (const spec of specs) {
      const resolved = query.resolve(spec);
      if (resolved !== undefined) return resolved;
    }
    return query.current();
  }

  // Pre-16 host: no settings-backed alias machinery. Resolve `provider/id` or bare id
  // from the registry; role aliases are meaningless here and skipped.
  if (config.model !== undefined) {
    try {
      const available = ctx.modelRegistry.getAvailable() as Model<Api>[];
      const slash = config.model.indexOf("/");
      if (slash > 0) {
        const provider = config.model.slice(0, slash);
        const id = config.model.slice(slash + 1);
        const exact = available.find((m) => m.provider === provider && m.id === id);
        if (exact !== undefined) return exact;
      }
      const byId = available.find((m) => m.id === config.model);
      if (byId !== undefined) return byId;
    } catch {
      // fall through to session model
    }
  }
  return ctx.model;
}

/** Returns a problem description, or undefined when every assignment carries a valid contract. */
function validateSpawnContracts(input: Record<string, unknown>): string | undefined {
  const assignments = spawnAssignments(input);
  if (assignments.length === 0) return "no assignments found in task call";
  for (const [index, assignment] of assignments.entries()) {
    const parsed = parseContract(assignment);
    if (isParseError(parsed)) return `assignment ${index + 1}: ${parsed.error}`;
  }
  return undefined;
}
