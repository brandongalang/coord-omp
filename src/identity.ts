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
    if (byFile) return { id: byFile.id, parentId: byFile.parentId, matchedBy: "sessionFile" };
  }

  const bySessionId = refs.find((r) => r.session?.sessionManager?.getSessionId?.() === ownId);
  if (bySessionId) return { id: bySessionId.id, parentId: bySessionId.parentId, matchedBy: "sessionId" };

  // Last structural guess: exactly one running non-Main agent while we are
  // clearly inside a subagent (no UI) — that's us.
  const running = refs.filter((r) => r.status === "running" && r.id !== "Main");
  if (!ctx.hasUI && running.length === 1) {
    return { id: running[0].id, parentId: running[0].parentId, matchedBy: "single-running" };
  }

  return { id: "Main", matchedBy: "fallback" };
}
