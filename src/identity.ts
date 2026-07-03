import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";

/**
 * Resolve this session's identity in omp's process-global AgentRegistry.
 *
 * omp allocates a stable agent id per session ("Main" for the root, an
 * AdjectiveNoun id per subagent) and records parent links — we reuse those
 * ids everywhere rather than inventing a second naming scheme.
 *
 * The registry lives at a package subpath that is not part of the public root
 * export, so resolution is defensive: if the import or the match fails, we
 * degrade to "Main" with no parent (solo mode) and coordination still works
 * for the root session.
 */

export interface SelfIdentity {
  id: string;
  parentId?: string;
  matchedBy: "sessionFile" | "sessionId" | "single-running" | "fallback";
}

interface RegistryRefLike {
  id: string;
  parentId?: string;
  kind: string;
  status: string;
  sessionFile: string | null;
  session: { sessionManager?: { getSessionId?: () => string } } | null;
}

interface RegistryLike {
  list(): RegistryRefLike[];
}

async function loadRegistry(): Promise<RegistryLike | undefined> {
  try {
    const mod = (await import("@oh-my-pi/pi-coding-agent/registry/agent-registry")) as {
      AgentRegistry?: { global(): RegistryLike };
    };
    return mod.AgentRegistry?.global();
  } catch {
    return undefined;
  }
}

export async function resolveSelf(ctx: ExtensionContext): Promise<SelfIdentity> {
  const registry = await loadRegistry();
  if (!registry) return { id: "Main", matchedBy: "fallback" };

  const refs = registry.list().filter((r) => r.kind !== "advisor");
  const ownFile = ctx.sessionManager.getSessionFile();
  const ownId = ctx.sessionManager.getSessionId();

  if (ownFile !== undefined) {
    const byFile = refs.find((r) => r.sessionFile === ownFile);
    if (byFile) return { id: byFile.id, parentId: normalizeParent(byFile, refs), matchedBy: "sessionFile" };
  }

  const bySessionId = refs.find((r) => r.session?.sessionManager?.getSessionId?.() === ownId);
  if (bySessionId) return { id: bySessionId.id, parentId: normalizeParent(bySessionId, refs), matchedBy: "sessionId" };

  // Last structural guess: exactly one running non-main agent while we are
  // clearly inside a subagent (no UI) — that's us.
  const running = refs.filter((r) => r.status === "running" && r.kind !== "main");
  if (!ctx.hasUI && running.length === 1) {
    return { id: running[0].id, parentId: normalizeParent(running[0], refs), matchedBy: "single-running" };
  }

  return { id: "Main", matchedBy: "fallback" };
}

/**
 * Registry refs have been observed carrying a self-referential parentId for
 * subagents (the executor's own-id prefix leaking into the parent link). A
 * subagent whose parent link is missing or points at itself gets the `main`
 * ref as its parent — self-parenting would misroute asks and scorecards.
 */
function normalizeParent(ref: RegistryRefLike, refs: RegistryRefLike[]): string | undefined {
  if (ref.kind === "main") return undefined;
  if (ref.parentId !== undefined && ref.parentId !== ref.id) return ref.parentId;
  return refs.find((r) => r.kind === "main")?.id;
}
