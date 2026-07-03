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

## Component 1: Contracts — enforced in-band blocks on every spawn

Drift is only detectable if "on track" is machine-readable. Three ways to get a contract, ranked:

- *(rejected)* Prompt convention — teach the orchestrator to state scope in the assignment. Nothing parses it; it's better prompting, not a system.
- *(rejected)* Schema-enforced wrapper tool (`coord_task` hiding native `task`) — strongest typing, but `ExtensionAPI` exposes tool *names* only (`getAllTools`); a registered tool has no way to invoke the native task tool's execute, so delegation would mean reimplementing the executor.
- *(chosen)* **Enforced in-band block.** Every task item's `assignment` must contain a fenced ```` ```coord-contract ```` block; the `tool_call` hook on `task` parses each one and **blocks the spawn with the template in the reason** when missing or malformed. The "malformed silently degrades" failure mode of a parse-only convention is eliminated by blocking — the model gets immediate corrective feedback and re-issues.

```
```coord-contract
deliverable: <one sentence: what "done" looks like>
scope_paths: <comma-separated globs, or omit for unscoped>
strict: <true|false — true blocks edits outside scope>
gates: <omit, or 'plan' to require parent approval before first write>
```
```

The block body is a tiny key/value format (not full YAML — no runtime dependency, no ambiguity). A one-time guidance message (`before_agent_start`, only when the `task` tool is active) teaches the orchestrator the format before its first spawn.

**The contract travels in-band**: it rides the assignment into the child's prompt, and the child's extension parses its own charter back out at `before_agent_start`. No side-channel matching of spawn ids to sessions.

**Top-level self-contract** (plan-mode/todo derivation) is deferred work; v0 contracts apply to spawns.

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

Tools: `coord_ask(question, timeout_minutes?, gate?)` (child→parent blocking ask; the pending tool call is the parking mechanism), `coord_answer(ask_id, reply)` (unparks the asker; answering a gate ask approves the gate), `coord_peek()` (board view). Sender identity is never a parameter (unforgeable).

| omp API | Used for |
|---|---|
| `pi.on("session_start" / "session_shutdown")` | registry-based identity + lineage binding, bus registration, contract close |
| `pi.on("before_agent_start")` | child parses its charter from the prompt; parent gets one-time contract-format guidance |
| `pi.on("tool_call")` | contract enforcement on `task` spawns (block on missing/invalid block); gate enforcement; scope-breach tripwire |
| `pi.on("tool_result")` | churn tripwires (edit counts, failing-command streaks); scorecard append on `task` completion |
| `pi.on("context")` | ephemeral warning injection (pure; zero tokens when quiet) |
| `pi.sendMessage({ deliverAs, triggerTurn })` | ask delivery to parent (`followUp` + wake), steering (`steer`) |
| `registerTool` | `coord_ask`, `coord_answer`, `coord_peek` |
| `registerCommand` | `/coord` (board, `log`, `answer`, `steer`) |
| `AgentRegistry.global()` (subpath import, defensive) | self id + parent link (omp's own agent ids reused; no second naming scheme) |
| Module-level singleton (`Symbol.for` keyed) | the parent↔child bus; duplicate installs converge on one bus |
| TTSR rule registration / WATCHDOG.md emission | deferred: opt-in escalated monitoring |

---

## Verification items

1. **Extensions load in subagent sessions** — *source-confirmed*: `runSubprocess` forwards `preloadedExtensionPaths` into the child's `CreateAgentSessionOptions`, and each child session calls `loadExtensions()` itself, binding instances to its own `ExtensionAPI`. Needs one live-run confirmation.
2. **Invoking native `task` from a custom tool** — *resolved by design change*: contracts are enforced on the native task tool via `tool_call` interception; no delegation needed.
3. **Async-job completions pass through `tool_result`?** The scorecard attachment point. Fallback: deliver the scorecard as a follow-up custom message instead of a result override. *Needs live-run confirmation.*
4. **Steer/custom message role preservation** — `sendMessage` takes `CustomMessage` (`role: "custom"`) with `deliverAs` options, so attribution is structural. Confirm custom-role messages reach the child model mid-run in practice.
5. **Child→parent identity detection** — *resolved*: `AgentRegistry.global()` records every agent (`id`, `parentId`, `sessionFile`, live session). `resolveSelf` matches by sessionFile, then sessionId, then single-running heuristic, degrading to "Main"/solo.

---

## Build order (v0)

1. Extension skeleton: factory, module bus, lineage detection, events JSONL.
2. Contract enforcement on `task` spawns + child-side charter binding + orchestrator guidance.
3. Tripwires: scope breach + churn, warn-first, parent alerts.
4. Scorecard on spawn completion.
5. `coord_ask` + `coord_answer` + gates.
6. `/coord` (board, log, answer, steer).

---

## Component 6: Goal gate — LLM-classified quality bar on native goal mode

omp natively implements Codex-`/goal`-equivalent goal mode (hidden `goal` tool with `create/get/complete/resume/drop`, auto-continuation, token budgets, `goal.enabled` on by default). coord-omp does not rebuild it; it gates activation quality, the same move as spawn-contract enforcement: a weak goal means the agent can claim "done" on something that isn't.

- **Enforcement point:** `tool_call` hook on the native `goal` tool, `op === "create"` only. `get/complete/resume/drop` pass through untouched — the gate must never break completion or resume flows.
- **Judgment is delegated to a classifier model** (the advisor pattern), not to syntactic checks. Deterministic pre-checks are minimal: non-empty, under 4,000 characters (Codex-parity hard limit). The judge scores the objective against a rubric distilled from Goalcraft's quality bar: named outcome, concrete verification surface (evidence, not intent), boundaries/constraints where relevant, done/blocked stop conditions, resistance to proxy-signal completion. Verdict is strict JSON `{verdict, reasons}`.
- **Modes** (config `goalGate.mode`): `block` (default) rejects with the judge's reasons plus a corrective compact template (Outcome / Context / Boundaries / Constraints / Verify / Iterate-done-stop) so the model self-corrects in one step; `warn` allows and queues a supervision warning; `off` bypasses.
- **Fail-open:** judge error, timeout, or no resolvable model allows the create and logs `goal_gate_error`. A flaky judge must never break goal mode.
- **Judge model selection taps omp's own selector machinery:** `ctx.models.resolve()` chain — `coord-omp.yml` `goalGate.model` → a user-configured `goalGate` role alias → `smol` role → session model. `/coord goalmodel` opens the native-style picker (`ctx.ui.select` over `ctx.models.list()`) and persists to the user-level `coord-omp.yml`.
- **Config:** optional `coord-omp.yml` at project root and `~/.omp/agent/` (project wins), parsed fail-safe like `WATCHDOG.yml`: `goalGate: { mode, model, instructions }`.
- **Goal-aware supervision:** `goal_updated` snapshots the goal onto the session handle and the audit log; spawn guidance notes that child contracts should stay within the goal's boundaries; scorecards prepend a `goal:` line so completion audits are read against the goal; `/coord` shows the active goal and resolved judge model.
- **Event kinds:** `goal_blocked`, `goal_gate_error`, `goal_updated`.

---

## Deferred work

- **Cross-process store** (SQLite WAL at `~/.pi/coord.db`) + CLI shim so a second omp instance or Claude Code can participate; the bus interface is designed so the store can slot in behind it.
- **Peer mode / file holds** for independent agents sharing a worktree (soft/exclusive holds, stale-read annotations, worktree-aware merge-risk advisories). Rare in a worktree-per-agent workflow; `isolated: true` spawns make it moot within a lineage.
- **Budget tripwires** (turn/token thresholds with warn-before-abort semantics).
- **Sibling findings bus**, if practice shows decompositions genuinely need it.
- **Rewind/branch reconciliation** of coordination state (`session_branch`/`session_switch`).
- **Retro agent** closing the audit loop automatically.
