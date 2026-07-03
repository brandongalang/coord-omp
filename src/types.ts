/** Coordination contract attached to a subagent spawn (or a top-level self-contract). */
export interface Contract {
  /** Globs the work should stay within. Empty = unscoped (no scope tripwire). */
  scope_paths: string[];
  /** If true, scope breaches block the edit instead of warning. */
  strict: boolean;
  /** What "done" looks like. */
  deliverable: string;
  /** Gates that must be approved by the parent before the first write. */
  gates: Array<"plan">;
  /** Where this contract came from. */
  source: "spawn" | "task-seed";
}

export interface ContractParseError {
  error: string;
}

export type CoordEventKind =
  | "session_registered"
  | "session_ended"
  | "contract_recorded"
  | "contract_bound"
  | "spawn_blocked"
  | "tripwire_scope"
  | "tripwire_churn"
  | "gate_blocked"
  | "gate_approved"
  | "ask_posted"
  | "ask_answered"
  | "ask_timeout"
  | "steer"
  | "scorecard"
  | "goal_blocked"
  | "goal_gate_error"
  | "goal_updated";

export interface CoordEvent {
  ts: string;
  kind: CoordEventKind;
  /** Registry agent id of the actor (e.g. "Main", "CrimsonOtter"). */
  agent: string;
  /** Registry agent id of the actor's parent, when known. */
  parent?: string;
  data?: Record<string, unknown>;
}

export interface Ask {
  id: string;
  from: string;
  to: string;
  body: string;
  gate: boolean;
  postedAt: number;
  timeoutMs: number;
  resolve: (answer: string | undefined) => void;
  settled: boolean;
}

/** Per-session tripwire bookkeeping. */
export interface TripwireState {
  /** edit/write counts per path (churn detection). */
  editCounts: Map<string, number>;
  /** consecutive failing bash commands. */
  failStreak: number;
  /** paths already warned about (scope), to avoid repeats. */
  warnedPaths: Set<string>;
  /** churn thresholds already warned about. */
  warnedChurn: Set<string>;
}
