# coord-omp

Contracts & supervision for [oh-my-pi](https://github.com/can1357/oh-my-pi) subagents. A single omp extension adding an accountability layer to omp's native orchestration:

- **`coord_task`** — a schema-enforced spawn tool: every subagent gets a machine-readable contract (scope paths, deliverable, optional gates) instead of a freeform prompt.
- **Drift tripwires** — deterministic checks (scope breach, churn) against the contract, warn-first, with opt-in TTSR/advisor escalation.
- **Completion scorecards** — a computed audit block stapled to every child's final report: deliverable vs. actual, scope adherence, tripwire history. Not self-reported.
- **`coord_ask`** — a child hitting genuine ambiguity parks on a blocking question with a timeout instead of guessing.
- **Audit log** — every spawn/tripwire/ask/gate/scorecard event per lineage, rendered by `/coord log`, so contract templates and decomposition improve over time.

Design rationale, component specs, and verification items: [SPEC.md](./SPEC.md).

## Status

Pre-alpha. The spec is settled; the extension is under construction. See SPEC.md → Build order.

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
