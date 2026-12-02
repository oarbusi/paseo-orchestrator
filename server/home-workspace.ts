import type { PaseoApi } from "@getpaseo/client";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "./config";
import { loadState, updateState } from "./state";

/**
 * Named workspaces that group the plugin's folder-less agents, so they don't each get a workspace:
 * "oncall" (pinned, titled On-call) and "orchestrator" (everything else without a checkout).
 */
const HOMES = {
  oncall: { title: "On-call", pinned: true },
  orchestrator: { title: "Orchestrator", pinned: false },
} as const;

export type HomeKind = keyof typeof HOMES;

const inflight = new Map<string, Promise<string>>();

/** Workspace id for a directory, created once and reused (recorded in state). */
export async function workspaceForDir(paseo: PaseoApi, key: string, dir: string, title: string, pinned = false): Promise<string> {
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const known = (await loadState()).workspaces?.[key];
    if (known) {
      const snapshot = await paseo.workspaces.ref(known).refresh().catch(() => null);
      if (snapshot && !(snapshot as { archivedAt?: string | null }).archivedAt) return known;
    }
    mkdirSync(dir, { recursive: true });
    const ws = await paseo.workspaces.open({ cwd: dir });
    await ws.setTitle(title).catch(() => undefined);
    if (pinned) await ws.setPinned(true).catch(() => undefined);
    await updateState((s) => {
      s.workspaces = { ...(s.workspaces ?? {}), [key]: ws.id };
    });
    return ws.id;
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

export function homeDir(kind: HomeKind): string {
  return join(STATE_DIR, kind);
}

export function homeWorkspace(paseo: PaseoApi, kind: HomeKind): Promise<string> {
  return workspaceForDir(paseo, `home:${kind}`, homeDir(kind), HOMES[kind].title, HOMES[kind].pinned);
}
