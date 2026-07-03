# coord-omp

Contracts & supervision for [oh-my-pi](https://github.com/can1357/oh-my-pi) subagents. A single omp extension adding an accountability layer to omp's native orchestration:

- **Contracts** — every `task` spawn must carry a fenced `coord-contract` block (deliverable, scope paths, optional strict mode and gates). Spawns without a valid block are rejected with the template, so the orchestrator self-corrects.
- **Drift tripwires** — deterministic checks against the contract (scope breach, edit churn, failing-command streaks), warn-first, injected into the drifting agent's next LLM call and alerted to its parent.
- **Completion scorecards** — a computed audit block appended to every `task` result: contract, tripwires fired, asks and their latency, gate status, scope adherence. Not self-reported.
- **`coord_ask`** — a child hitting genuine ambiguity parks on a blocking question (with timeout) instead of guessing; the parent answers via `coord_answer`, the human via `/coord answer`.
- **Audit log** — every spawn/tripwire/ask/gate/scorecard event per lineage in `__coord_events.jsonl`, rendered by `/coord log`, so contract templates and decomposition improve over time.

Design rationale, component specs, and verification items: [SPEC.md](./SPEC.md).

## Contract format

Inside each task assignment:

````
```coord-contract
deliverable: Extract pagination into src/api/pagination.ts with tests passing.
scope_paths: src/api/**, tests/api/**
strict: false
gates: plan
```
````

Only `deliverable` is required. `strict: true` blocks out-of-scope edits instead of warning. `gates: plan` requires parent approval (a gate `coord_ask`) before the child's first write.

## Status

v0 implemented (contracts, tripwires, scorecards, asks/gates, audit log, `/coord`). Pending live-run verification against an omp session — see SPEC.md → Verification items. Not yet published to npm.

## Install

Once published:

```sh
omp install npm:coord-omp
```

For development, drop or link the entry into an omp discovery root:

```sh
# user-level
ln -s "$(pwd)/src/index.ts" ~/.omp/agent/extensions/coord-omp.ts
```

## License

MIT
