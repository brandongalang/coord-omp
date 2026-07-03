import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ask, Contract, CoordEvent, CoordEventKind, TripwireState } from "./types.js";

/**
 * Process-global coordination bus.
 *
 * Parent and subagent sessions run in one omp process, and this module is
 * imported once per process — so a global singleton connects every session's
 * extension instance. Keyed under a global Symbol so a duplicate copy of the
 * module (user-level AND project-level install) still converges on one bus.
 */

export interface SessionHandle {
  /** Registry agent id ("Main", "CrimsonOtter", ...). */
  id: string;
  parentId?: string;
  /** Deliver a message into this session. Bound to the session's ExtensionAPI. */
  deliver: (text: string, deliverAs: "steer" | "followUp" | "nextTurn", triggerTurn: boolean) => void;
  /** Notify this session's human, if it has UI. */
  notify?: (text: string) => void;
  contract?: Contract;
  /** Gates from the contract not yet approved. */
  pendingGates: Set<string>;
  /** Warnings queued for injection at this session's next LLM call. */
  pendingWarnings: string[];
  tripwires: TripwireState;
  /** Tripwire kinds fired, for the scorecard. */
  tripwireLog: Array<{ kind: string; detail: string }>;
  askLog: Array<{ body: string; answered: boolean; latencyMs?: number }>;
  endedAt?: number;
  /** Set once this session's scorecard has been delivered to its parent (either path). */
  scorecardDelivered?: boolean;
  /** Active native goal snapshot for goal-aware supervision. */
  goal?: { objective: string; status: string };
}

class CoordBus {
  readonly sessions = new Map<string, SessionHandle>();
  readonly asks = new Map<string, Ask>();
  private eventFile: string | undefined;
  private askCounter = 0;

  registerSession(handle: SessionHandle): void {
    this.sessions.set(handle.id, handle);
  }

  endSession(id: string): void {
    const handle = this.sessions.get(id);
    if (handle) handle.endedAt = Date.now();
  }

  get(id: string): SessionHandle | undefined {
    return this.sessions.get(id);
  }

  children(parentId: string): SessionHandle[] {
    return [...this.sessions.values()].filter((s) => s.parentId === parentId);
  }

  /** The events JSONL lives in the root session's artifacts dir; first registrant wins. */
  setEventFileDir(dir: string): void {
    if (this.eventFile !== undefined) return;
    this.eventFile = join(dir, "__coord_events.jsonl");
  }

  logEvent(kind: CoordEventKind, agent: string, data?: Record<string, unknown>, parent?: string): void {
    const event: CoordEvent = { ts: new Date().toISOString(), kind, agent, parent, data };
    if (this.eventFile !== undefined) {
      try {
        mkdirSync(dirname(this.eventFile), { recursive: true });
        appendFileSync(this.eventFile, `${JSON.stringify(event)}\n`);
      } catch {
        // Audit logging must never break the session (fail-open).
      }
    }
  }

  getEventFile(): string | undefined {
    return this.eventFile;
  }

  /**
   * Post a blocking ask from a child to its parent. Resolves with the answer,
   * or undefined on timeout. A pending tool call awaiting this promise is the
   * parking mechanism — the child's loop is structurally suspended.
   */
  postAsk(from: string, body: string, gate: boolean, timeoutMs: number, signal?: AbortSignal): { id: string; answer: Promise<string | undefined> } {
    const fromHandle = this.sessions.get(from);
    const parentId = fromHandle?.parentId ?? "Main";
    const id = `ask-${++this.askCounter}`;

    let resolveFn: (answer: string | undefined) => void = () => {};
    const answer = new Promise<string | undefined>((resolve) => {
      resolveFn = resolve;
    });

    const ask: Ask = { id, from, to: parentId, body, gate, postedAt: Date.now(), timeoutMs, resolve: resolveFn, settled: false };
    this.asks.set(id, ask);

    const timer = setTimeout(() => this.settleAsk(id, undefined, "timeout"), timeoutMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      this.settleAsk(id, undefined, "abort");
    });

    // Deliver to the parent: mid-run if active (followUp), waking it if idle (triggerTurn).
    const parent = this.sessions.get(parentId);
    const envelope = [
      `<coordination>`,
      `<ask id="${id}" from="${from}"${gate ? ' gate="true"' : ""}>`,
      body,
      `</ask>`,
      `<note>This question is from subagent ${from} (an AI agent, not your human operator). It is PARKED until you answer. Answer with the coord_answer tool: coord_answer(ask_id: "${id}", reply: "...").</note>`,
      `</coordination>`,
    ].join("\n");
    if (parent) {
      parent.deliver(envelope, "followUp", true);
    }
    // Human fallback surface, regardless of parent liveness.
    parent?.notify?.(`coord: ${from} asked${gate ? " (gate)" : ""}: ${body.slice(0, 80)} — /coord answer ${id} <reply>`);

    this.logEvent("ask_posted", from, { id, gate, body }, parentId);
    fromHandle?.askLog.push({ body, answered: false });
    return { id, answer };
  }

  settleAsk(id: string, reply: string | undefined, cause: "answer" | "timeout" | "abort"): boolean {
    const ask = this.asks.get(id);
    if (!ask || ask.settled) return false;
    ask.settled = true;
    ask.resolve(reply);

    const fromHandle = this.sessions.get(ask.from);
    const entry = fromHandle?.askLog.find((a) => a.body === ask.body && !a.answered);
    if (entry && cause === "answer") {
      entry.answered = true;
      entry.latencyMs = Date.now() - ask.postedAt;
    }
    if (cause === "answer" && ask.gate && fromHandle) {
      fromHandle.pendingGates.clear();
      this.logEvent("gate_approved", ask.from, { id });
    }
    this.logEvent(cause === "answer" ? "ask_answered" : "ask_timeout", ask.from, { id, cause }, ask.to);
    return true;
  }

  pendingAsks(): Ask[] {
    return [...this.asks.values()].filter((a) => !a.settled);
  }
}

const BUS_KEY = Symbol.for("coord-omp.bus.v1");

export function getBus(): CoordBus {
  const holder = globalThis as unknown as Record<symbol, CoordBus | undefined>;
  holder[BUS_KEY] ??= new CoordBus();
  return holder[BUS_KEY];
}

export type { CoordBus };
