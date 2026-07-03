import type { Contract, ContractParseError } from "./types.js";

/**
 * Contracts travel IN-BAND: a fenced ```coord-contract block inside each task
 * item's `assignment`. The tool_call hook on `task` enforces presence and
 * validity (blocking the spawn with the template on failure), and the child's
 * extension parses its own charter back out of its prompt. No side channel,
 * no schema fork of the native task tool.
 *
 * The block body is a deliberately tiny key/value format (not full YAML — no
 * runtime dependency, no ambiguity):
 *
 * ```coord-contract
 * deliverable: One sentence describing what "done" looks like.
 * scope_paths: src/api/**, src/types.ts
 * strict: false
 * gates: plan
 * ```
 */

const FENCE_RE = /```coord-contract\s*\n([\s\S]*?)```/;

export const CONTRACT_TEMPLATE = [
  "```coord-contract",
  'deliverable: One sentence describing what "done" looks like.',
  "scope_paths: src/example/**, docs/example.md",
  "```",
  "Required: deliverable. Optional lines: `scope_paths: <comma-separated globs>` (leave the line out entirely for unscoped work), `strict: true` (blocks edits outside scope instead of warning), `gates: plan` (parent approval required before the first write).",
].join("\n");

export function hasContractBlock(assignment: string): boolean {
  return FENCE_RE.test(assignment);
}

export function parseContract(assignment: string): Contract | ContractParseError {
  const match = FENCE_RE.exec(assignment);
  if (!match) return { error: "missing ```coord-contract block" };

  const fields = new Map<string, string>();
  for (const rawLine of match[1].split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) return { error: `malformed line (expected key: value): ${line}` };
    fields.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }

  const deliverable = fields.get("deliverable") ?? "";
  if (deliverable.length === 0) return { error: "deliverable is required" };

  const scopeRaw = fields.get("scope_paths") ?? "";
  const scope_paths = scopeRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const strictRaw = (fields.get("strict") ?? "false").toLowerCase();
  if (strictRaw !== "true" && strictRaw !== "false") {
    return { error: `strict must be true or false, got: ${strictRaw}` };
  }

  const gatesRaw = fields.get("gates") ?? "";
  const gates: Array<"plan"> = [];
  for (const gate of gatesRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0)) {
    if (gate !== "plan") return { error: `unknown gate: ${gate} (supported: plan)` };
    gates.push(gate);
  }

  return { scope_paths, strict: strictRaw === "true", deliverable, gates, source: "spawn" };
}

export function isParseError(value: Contract | ContractParseError): value is ContractParseError {
  return "error" in value;
}

/** Glob match, git-pathspec-flavored subset: `**` crosses directories, `*` within a segment. */
export function pathInScope(relPath: string, scopePaths: string[]): boolean {
  if (scopePaths.length === 0) return true;
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return scopePaths.some((glob) => globMatch(normalized, glob.replace(/^\.\//, "")));
}

function globMatch(path: string, glob: string): boolean {
  // A bare directory prefix (e.g. "src/api" or "src/api/") covers everything under it.
  if (!glob.includes("*")) {
    return path === glob || path.startsWith(glob.endsWith("/") ? glob : `${glob}/`);
  }
  const regex = new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*)/)
      .map((part) => {
        if (part === "**/") return "(?:.*/)?";
        if (part === "**") return ".*";
        if (part === "*") return "[^/]*";
        return part.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
      })
      .join("")}$`,
  );
  return regex.test(path);
}

export function describeContract(contract: Contract): string {
  const scope = contract.scope_paths.length > 0 ? contract.scope_paths.join(", ") : "(unscoped)";
  const extras = [
    contract.strict ? "strict" : undefined,
    contract.gates.length > 0 ? `gates: ${contract.gates.join(",")}` : undefined,
  ]
    .filter((s): s is string => s !== undefined)
    .join("; ");
  return `${contract.deliverable} — scope: ${scope}${extras.length > 0 ? ` (${extras})` : ""}`;
}
