# coord-omp — Contracts & Supervision for omp Subagents

A single omp extension adding an **accountability layer** to omp's native subagent orchestration: task contracts, drift tripwires, completion scorecards, blocking clarification asks, and a lineage audit log. v0 is single-process with no external store.

## Motivation

omp natively provides delivery, presence, parallelism, and observation:

| Native mechanism | What it gives |
|---|---|
| `pi.sendMessage(msg, { deliverAs: "steer" \| "followUp" \| "nextTurn", triggerTurn })` | Mid-run interruption, queued delivery, idle wake-up — the full delivery tier system |
| Async task jobs (`async.enabled=true`) | `task` returns immediately; children run as background jobs; the parent keeps a live loop |
| IRC peer roster + `irc` tool | In-process agent-to-agent messaging; children see peers in their system prompt |
| Agent registry (`AgentOutputManager`) | Stable AdjectiveNoun ids; finished agents stay interrogable (idle → parked) |
| TTSR rules | Stream-level pattern rules that can interrupt mid-generation |
| Advisor / WATCHDOG (`advisor.subagents`) | Isolated per-session observer model — semantic monitoring substrate |
| Isolated workspaces (`isolated: true`) | Children return patches/branches; sibling file conflicts structurally impossible |
| `yield` tool + output schemas | Structured child completion |

What it lacks is **accountability**: no machine-readable charter for a spawn, no measurement of activity against a charter, no independent verdict on the result (children self-report), no primitive for a child to stop and ask instead of guessing, and no queryable per-lineage audit trail. coord-omp adds exactly that layer and defers to native machinery for everything else.

(Design lineage: this began as a critique of [mcp_agent_mail](https://github.com/dicklesworthstone/mcp_agent_mail)'s email-era model — polling inboxes, registration ceremony, ~30 tools. The push/implicit-lifecycle principles survive here; the mailbox does not.)

## Core jobs

1. **Contracts** — every spawn carries a machine-readable charter: scope paths, deliverable, optional gates.
2. **Bounded drift** — tripwires check activity against the contract within a turn, not at completion. Warn-first.
3. **Independent verdict** — a computed scorecard stapled to every child completion; not self-reported.
4. **Ask, don't guess** — a child hitting genuine ambiguity parks on a blocking question with a timeout, instead of building 30 turns on a wrong assumption.
5. **The audit loop** — every spawn/tripwire/ask/gate/scorecard event is logged per lineage; reviewing the log improves contract templates and decomposition over time.

## Non-goals (v0)

- Cross-process / cross-machine coordination (two omp instances, or omp + other harnesses). Deferred; see Deferred work.
- File holds / peer coordination between independent agents. Deferred.
- Token/turn budget tripwires (omp's native wall-clock/budget aborts suffice for runaway protection).
- Continuous telemetry into the parent — it taxes every parent LLM call and delivers to an agent that is often not listening.
- Web UI, mail archives, contact policies, attachments.

## Packaging: one ordinary extension

Everything ships as a single npm package with a default-export factory `(pi: ExtensionAPI) => void`, installed through omp's plugin system. No fork, no core patches. Surface used: `registerTool`, `setActiveTools`, `pi.on(...)` hooks, `registerCommand`, `sendMessage`/`appendEntry`, `registerMessageRenderer`.

**Cross-session plumbing:** parent and child sessions run in the same process (`runSubprocess` creates in-process child sessions) and the extension module is imported once per process — so a **module-level singleton bus** connects the parent's extension instance to each child's. No SQLite, no IPC. The audit log is JSONL in the session artifacts dir (the same pattern the advisor uses for `__advisor.jsonl`).

---

## Component 1: `coord_task` — the contract-carrying spawn tool

Drift is only detectable if "on track" is machine-readable. Three ways to get a contract, ranked:

- *(rejected)* Prompt convention — teach the orchestrator to state scope in the assignment. Nothing parses it; it's better prompting, not a system.
- *(rejected)* Fenced `contract:` YAML inside `assignment`, parsed by a `tool_call` hook — works, but relies on the model formatting YAML; malformed contracts silently degrade.
- *(chosen)* **Schema-enforced wrapper tool.** `pi.registerTool("coord_task", ...)` with an explicit zod schema; `pi.setActiveTools()` hides the native `task` tool. The model literally cannot spawn without filling the contract fields; the schema description does the teaching.

```ts
coord_task({
  agent: string,
  context: string,              // shared background (native task passthrough)
  tasks: [{
    id?, role?,
    assignment: string,          // the work (native passthrough)
    scope_paths: string[],       // globs the work should stay within; [] = unscoped
    strict?: boolean,            // scope breaches block instead of warn
    deliverable: string,         // what "done" looks like
    gates?: ("plan")[],          // parent approval required before first write
    monitor?: "none"|"ttsr"|"advisor",  // escalated drift detection (see tripwires)
    isolated?: boolean,          // native passthrough
  }]
})
```

Execution: validate → record contract on the bus keyed by spawn id → render the contract into the child's `assignment` text (the contract is the child's charter, not hidden metadata) → delegate to the native `task` tool. All native behavior (async jobs, isolation, semaphore, yield) is inherited.

**Top-level self-contract:** at `session_start` a root agent gets a self-contract seeded from its first prompt, refined by plan-mode approval (scope/deliverable extracted from the approved plan) and `todo_reminder` progression. Drift detection thus applies to top-level agents too — serving the human exactly as tripwires serve a parent.

---

## Component 2: Drift tripwires (warn-first, free until they fire)

Deterministic checks in the *child's* hooks — zero LLM cost at steady state:

| Tripwire | Signal | Hook |
|---|---|---|
| **Scope breach** | `edit`/`write` on paths outside `scope_paths` | `tool_call` (blocks only when `strict`) |
| **Churn** | same file edited N times, repeated failing commands, todo list rewritten repeatedly | `turn_end` |

When a tripwire fires: the child gets an injected warning at its next LLM call, first position ("you are editing outside your assigned scope (`src/auth/**`) — justify against your objective or return to task"); the parent gets a `tripwire` notice via the bus; an event is logged.

**Escalated monitoring (opt-in per contract via `monitor`):**

- `ttsr` — the extension registers a TTSR rule generated from the contract; TTSR watches the *stream* and can interrupt mid-generation, before the turn even completes.
- `advisor` — the extension emits a WATCHDOG.md snippet stating the contract, and the child's advisor (`advisor.subagents: true`) becomes a semantic drift monitor at its own token cost — catching what deterministic checks can't ("reading auth code for a docs task").

---

## Component 3: Completion scorecard (independent verdict)

Children finish through `yield` and self-report. The scorecard is *computed*: a `tool_result` hook on the spawn tool appends an audit block to the child's final report — deliverable vs. actual, scope adherence (files touched vs. `scope_paths`), tripwires fired, asks made and their latency, gate history. The parent gets its audit digest exactly once, at the moment it must judge the result — near-zero steady-state cost.

A contract with unmeasurable fields yields "unmeasurable," never "passed."

Deliberately **no telemetry stream** into the parent: it taxes every parent LLM call and, when the parent is synchronous, delivers to an agent that isn't listening. Visibility = tripwire alerts (exceptional) + `coord_peek` (pull) + scorecard (once).

---

## Component 4: `coord_ask` — blocking clarification + gates

An RPC from child to parent, implemented as **a tool call that doesn't return until answered**:

1. Child hits ambiguity: `coord_ask("user_id or account_id as the canonical join key?", timeout: "10m")`.
2. The tool's `execute()` posts the question to the bus and awaits (honoring the abort signal). A pending tool call *is* the parking mechanism — the child's loop is structurally suspended; it cannot proceed to guess.
3. The parent receives the question via `pi.sendMessage(..., { deliverAs: "followUp", triggerTurn: true })` — delivered mid-run if active, waking it if idle. (With `async.enabled=true` the native task tool returns immediately and the parent keeps a live loop, so it is available to answer.)
4. The answer resolves the await and returns **as the tool result** — landing exactly where the child's reasoning needs it.
5. On timeout: "No answer within 10m. Proceed with your stated assumption and flag it in your final report" (or abort, per contract). A parked child always terminates.

**Gates** are the same primitive inverted: with `gates: ["plan"]`, the child's first `edit`/`write` is blocked by its `tool_call` hook until a gate-ask ("here is my plan — approve?") is answered.

**Lineage-only.** Blocking is sound within a lineage: the parent is alive by construction and responsible. Peers never block (parked peers deadlock; peer recipients may be idle) — peer/sibling chatter defers to omp's native IRC.

**Parent → child steering** needs no new tool: the parent (or human) delivers into the child's session via `sendMessage(deliverAs: "steer")` through the bus — `/coord steer <child> <msg>` for the human; the answer path covers the parent.

---

## Component 5: Audit log + the improvement loop

Every hook appends an event to a per-lineage JSONL in the session artifacts dir (the advisor's `__advisor.jsonl` pattern): spawn + contract, tripwire fired, ask/answer + latency, gate decision, steer, scorecard verdict.

- **`/coord log`** renders the lineage timeline for post-mortems: "worker-2's asks both timed out — my contracts underspecify the data model"; "3 of 4 scope breaches were on `types.ts` — shared types belong in default allowed paths."
- **The loop:** reviewing the log turns event patterns into contract template revisions — the log is training data for delegation habits. Future: a periodic retro agent reads the log and proposes revisions; feed findings into omp's hindsight memory so the orchestrator recalls "vague scoping drifted last time."

---

## Delivery & attribution

- **Tiers map to native `deliverAs`:** interrupt → `"steer"`; queued → `"followUp"`; idle wake → `"nextTurn"` + `triggerTurn: true`.
- **Structural attribution:** coordination messages are appended as custom messages (`customType: "coord-message"`, `attribution` = sender) with a registered message renderer — never `role: "user"`, never `sendUserMessage`. A peer/parent message carries agent authority, not operator authority.
- **Envelope:** injected bodies are wrapped with sender identity + a standing note that they come from AI agents, not the operator — considered, not obeyed.
- **Unforgeable sender:** no tool takes a `from` parameter; identity is bound to the calling session's extension instance.
- **Durable vs ephemeral:** the `context` hook's injections exist for one LLM call only — used for tripwire warnings and status. Anything the agent must *remember* (its contract, open asks) is appended as durable custom messages, and `session.compacting` pins contract + open-ask state into compaction summaries.

---

## Human oversight

- **Status line:** `2 children live · 1 tripwire · 1 ask pending`.
- **`/coord`:** lineage tree (children, contracts, tripwires, pending asks/gates); `/coord answer <id> <msg>`; `/coord steer <child> <msg>`; `/coord abort <child>`.
- **`/coord log`:** the audit timeline (Component 5).
- **Escalation:** asks route to the human (notification + `/coord answer`) when the parent doesn't answer within the timeout window; on parent death, open asks fail over to the human.

---

## omp surface mapping (reference)

| omp API | Used for |
|---|---|
| `registerTool` + `setActiveTools` | `coord_task` (replaces native `task` in the active set), `coord_ask`, `coord_peek` |
| `pi.on("session_start" / "session_shutdown")` | lineage binding, self-contract seed, contract close |
| `pi.on("tool_call")` | scope-breach tripwire (child), gate enforcement (block first write until gate-ask answered) |
| `pi.on("tool_result")` | scorecard append on spawn completion |
| `pi.on("turn_end")` | churn tripwires |
| `pi.on("context")` | ephemeral warning/status injection (pure; zero tokens when quiet) |
| `pi.on("before_agent_start")` | child charter render; parent lineage roster |
| `pi.on("session.compacting")` | pin contract + open asks into compaction summary |
| `pi.on("todo_reminder")` + plan-mode approval | self-contract refresh |
| `pi.sendMessage({ deliverAs, triggerTurn })` | ask delivery to parent, steer delivery to child |
| `appendEntry` + `registerMessageRenderer` | durable `coord-message` entries with proper attribution/display |
| `registerCommand` | `/coord`, `/coord log` |
| Module-level singleton | the parent↔child bus (same-process sessions share the module instance) |
| TTSR rule registration / WATCHDOG.md emission | opt-in escalated monitoring (`monitor: ttsr \| advisor`) |

---

## Verification items (check against omp source early)

1. **Extensions load in subagent sessions?** Child sessions are created by `runSubprocess` in-process; confirm the extension runner initializes for them and hooks fire. Fallback: parent-side-only mode — contracts + scorecards from the spawn tool's inputs/outputs; tripwires/asks unavailable.
2. **Invoking the native `task` tool from a custom tool.** `coord_task` delegates to it; confirm a registered tool can call another tool's execute (via `getAllTools` or equivalent). Fallback: re-expose native `task` and drop to hook-parsed contracts (option b).
3. **Async-job completions pass through `tool_result`?** The scorecard attachment point. Fallback: append the scorecard as a follow-up custom message instead of a result override.
4. **Steer delivery preserves custom roles?** If steering forces user-role transport, apply the envelope mitigation (`[coord]` prefix + standing system note).
5. **Child→parent identity detection.** How a child session knows its parent/spawn id from inside the extension (env, session metadata, or bus handshake keyed by the allocated agent id).

---

## Build order (v0)

1. Extension skeleton: factory, module bus, lineage detection, events JSONL.
2. `coord_task`: schema, native-task delegation, charter render into child.
3. Tripwires: scope breach + churn, warn-first, parent alerts.
4. Scorecard on spawn completion.
5. `coord_ask` + gates (verification item 1 permitting).
6. `/coord`, `/coord log`, status line, guidance block, message renderer.

---

## Deferred work

- **Cross-process store** (SQLite WAL at `~/.pi/coord.db`) + CLI shim so a second omp instance or Claude Code can participate; the bus interface is designed so the store can slot in behind it.
- **Peer mode / file holds** for independent agents sharing a worktree (soft/exclusive holds, stale-read annotations, worktree-aware merge-risk advisories). Rare in a worktree-per-agent workflow; `isolated: true` spawns make it moot within a lineage.
- **Budget tripwires** (turn/token thresholds with warn-before-abort semantics).
- **Sibling findings bus**, if practice shows decompositions genuinely need it.
- **Rewind/branch reconciliation** of coordination state (`session_branch`/`session_switch`).
- **Retro agent** closing the audit loop automatically.
