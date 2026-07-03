import fs from "node:fs";
import path from "node:path";
import type { AssistantMessage, TextContent } from "@oh-my-pi/pi-ai/types";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

/** Goal gate behavior when the classifier rejects an objective. */
export interface GoalGateConfig {
  mode: "block" | "warn" | "off";
  model?: string;
  instructions?: string;
}

export const DEFAULT_GOAL_GATE: GoalGateConfig = { mode: "block" };

/** Corrective compact objective shape returned on block. */
export const GOAL_TEMPLATE = [
  "Outcome: <what must be true at the end>",
  "Context: <starting point: repo, branch, artifact, known state> (optional)",
  "Boundaries: <files, systems, tools the work stays within; deliverables> (optional)",
  "Constraints: <what must not regress> (optional)",
  "Verify: <tests, commands, artifacts, logs, or explicit confirmation that proves it>",
  'Iterate/done/stop: <how to pick the next action; what "done" requires as evidence; when to stop as blocked and what to report>',
].join("\n");

/** System prompt for the classifier judge (Goalcraft quality bar). */
export const GOAL_RUBRIC = `You judge whether an agent objective is fit for enforced goal mode.

A PASSING objective must:
(a) Name a concrete outcome — what must be true at the end, not a vague ambition.
(b) Name a concrete verification surface — evidence (tests, commands, artifacts, logs, PR state, or explicit user confirmation), not intent or effort.
(c) Define done and blocked stop conditions — when to stop as complete vs when to stop and report blocked.
(d) Make premature or proxy-signal completion hard — "done" cannot be self-reported without auditable proof.
(e) Include boundaries and constraints when the work touches shared code or risky surfaces.

FAIL objectives that:
- State vague ambitions ("make it better", "clean up the code", "improve performance" without measurable proof).
- Lack an auditable finish line.
- Treat "done" as self-reported without naming verification evidence.

Answer with STRICT JSON only, no markdown or prose:
{"verdict":"pass"|"fail","reasons":["..."]}

On fail, reasons is required: each reason one actionable sentence the author can use to revise the objective.
On pass, reasons may be an empty array.`;

const MAX_OBJECTIVE_CHARS = 4000;
const DEFAULT_JUDGE_TIMEOUT_MS = 15_000;

type CompleteSimpleFn = (
  model: Model<Api>,
  context: {
    systemPrompt?: string[];
    messages: Array<{
      role: "user";
      content: Array<{ type: "text"; text: string }>;
      timestamp: number;
    }>;
  },
  options?: { apiKey?: string; signal?: AbortSignal },
) => Promise<AssistantMessage>;

/**
 * Deterministic pre-check before the classifier runs.
 * @returns Problem text when invalid; undefined when OK.
 */
export function precheckObjective(objective: unknown): string | undefined {
  if (typeof objective !== "string") return "objective must be a non-empty string";
  const trimmed = objective.trim();
  if (trimmed.length === 0) return "objective must be a non-empty string";
  if (objective.length >= MAX_OBJECTIVE_CHARS) {
    return `objective must be under ${MAX_OBJECTIVE_CHARS} characters`;
  }
  return undefined;
}

/**
 * Extract and validate a verdict from judge output.
 * Tolerates code fences and surrounding prose; returns undefined when unparseable.
 */
export function parseVerdict(text: string): { verdict: "pass" | "fail"; reasons: string[] } | undefined {
  const jsonText = extractFirstJsonObject(text);
  if (jsonText === undefined) return undefined;

  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!isVerdictShape(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Classify an objective against {@link GOAL_RUBRIC}.
 * Fail-open callers treat undefined as allow — this function never throws.
 */
export async function judgeObjective(
  objective: string,
  model: Model<Api>,
  options: { apiKey?: string; extraRubric?: string; timeoutMs?: number } = {},
): Promise<{ verdict: "pass" | "fail"; reasons: string[] } | undefined> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_JUDGE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let rubric = GOAL_RUBRIC;
    if (options.extraRubric !== undefined && options.extraRubric.length > 0) {
      rubric = `${GOAL_RUBRIC}\n\n${options.extraRubric}`;
    }

    const { completeSimple } = (await import("@oh-my-pi/pi-ai")) as unknown as {
      completeSimple: CompleteSimpleFn;
    };
    const response = await completeSimple(
      model,
      {
        systemPrompt: [rubric],
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: objective }],
            timestamp: Date.now(),
          },
        ],
      },
      {
        apiKey: options.apiKey,
        // No explicit reasoning effort: models advertise different supported
        // effort sets (some none), and an unsupported effort throws — which
        // would silently fail-open the gate on every call.
        signal: controller.signal,
      },
    );

    return parseVerdict(extractAssistantText(response));
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load goal gate settings from user-level then project-level coord-omp.yml.
 * Project values override user values per field. Missing or broken layers never throw.
 */
export function loadGoalGateConfig(cwd: string, agentDir: string): GoalGateConfig {
  const merged: GoalGateConfig = { ...DEFAULT_GOAL_GATE };

  const agentPath = path.join(agentDir, "coord-omp.yml");
  const projectPath = path.join(cwd, "coord-omp.yml");

  mergeGoalGateLayer(merged, readGoalGateLayer(agentPath));
  mergeGoalGateLayer(merged, readGoalGateLayer(projectPath));

  return merged;
}

/** Persist the judge model selector to the user-level coord-omp.yml. Never throws. */
export function saveGoalGateModel(model: string, agentDir: string): void {
  try {
    const filePath = path.join(agentDir, "coord-omp.yml");
    fs.mkdirSync(agentDir, { recursive: true });

    let content: string;
    if (fs.existsSync(filePath)) {
      content = fs.readFileSync(filePath, "utf8");
      content = upsertGoalGateModel(content, model);
    } else {
      content = `goalGate:\n  model: ${model}\n`;
    }

    fs.writeFileSync(filePath, content, "utf8");
  } catch {
    // fail-safe: persistence is best-effort
  }
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function extractFirstJsonObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start === -1) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }

  return undefined;
}

function isVerdictShape(value: unknown): value is { verdict: "pass" | "fail"; reasons: string[] } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.verdict !== "pass" && record.verdict !== "fail") return false;
  if (!Array.isArray(record.reasons)) return false;
  return record.reasons.every((r) => typeof r === "string");
}

function mergeGoalGateLayer(target: GoalGateConfig, layer: Partial<GoalGateConfig>): void {
  if (layer.mode !== undefined) target.mode = layer.mode;
  if (layer.model !== undefined) target.model = layer.model;
  if (layer.instructions !== undefined) target.instructions = layer.instructions;
}

function readGoalGateLayer(filePath: string): Partial<GoalGateConfig> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const text = fs.readFileSync(filePath, "utf8");
    return parseCoordOmpYamlSubset(text);
  } catch {
    return {};
  }
}

/**
 * Deliberate YAML subset for coord-omp.yml — only the `goalGate:` block with 2-space
 * indentation. No third-party parser; unknown keys and invalid modes are ignored.
 */
function parseCoordOmpYamlSubset(text: string): Partial<GoalGateConfig> {
  const lines = text.split("\n");
  const result: Partial<GoalGateConfig> = {};

  let sectionStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^goalGate:\s*$/.test(lines[i])) {
      sectionStart = i;
      break;
    }
  }
  if (sectionStart === -1) return result;

  for (let i = sectionStart + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;

    const indent = line.search(/\S/);
    if (indent <= 0) break;

    const body = line.slice(indent);
    const colon = body.indexOf(":");
    if (colon === -1) continue;

    const key = body.slice(0, colon).trim();
    const rawValue = body.slice(colon + 1).trim();

    if (key === "mode") {
      const mode = stripYamlQuotes(rawValue);
      if (mode === "block" || mode === "warn" || mode === "off") {
        result.mode = mode;
      }
      continue;
    }

    if (key === "model") {
      const model = stripYamlQuotes(rawValue);
      if (model.length > 0) result.model = model;
      continue;
    }

    if (key === "instructions") {
      if (rawValue === "|") {
        const blockIndent = indent + 2;
        const blockLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const blockLine = lines[j];
          if (blockLine.trim().length === 0) {
            blockLines.push("");
            j++;
            continue;
          }
          const blockLineIndent = blockLine.search(/\S/);
          if (blockLineIndent < blockIndent) break;
          blockLines.push(blockLine.slice(blockLineIndent));
          j++;
        }
        i = j - 1;
        result.instructions = dedentBlockLines(blockLines).replace(/\n$/, "");
      } else {
        const instructions = stripYamlQuotes(rawValue);
        if (instructions.length > 0) result.instructions = instructions;
      }
    }
  }

  return result;
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function dedentBlockLines(lines: string[]): string {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return lines.join("\n");

  const minIndent = Math.min(...nonEmpty.map((l) => l.search(/\S/)).filter((n) => n >= 0));
  return lines
    .map((l) => {
      if (l.trim().length === 0) return "";
      const idx = l.search(/\S/);
      if (idx < 0) return "";
      const strip = Math.min(idx, minIndent);
      return l.slice(strip);
    })
    .join("\n");
}

function upsertGoalGateModel(content: string, model: string): string {
  if (!/^goalGate:\s*$/m.test(content)) {
    const suffix = content.endsWith("\n") ? "" : "\n";
    return `${content}${suffix}goalGate:\n  model: ${model}\n`;
  }

  const modelLine = `  model: ${model}`;
  if (/^  model:\s*.+$/m.test(content)) {
    return content.replace(/^  model:\s*.+$/m, modelLine);
  }

  return content.replace(/^goalGate:\s*$/m, `goalGate:\n${modelLine}`);
}
