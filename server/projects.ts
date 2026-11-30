import { reposDir, worktreesAllowed } from "./settings";
import type { PaseoApi } from "@getpaseo/client";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { run, tryRun } from "./exec";

/** Root of the local Paseo project for a GitHub repo ("owner/name"), or null. */
export async function localRepoRoot(paseo: PaseoApi, nameWithOwner: string): Promise<string | null> {
  const { projects } = await paseo.projects.list();
  const key = `remote:github.com/${nameWithOwner}`.toLowerCase();
  const match = projects.find((p) => (p.projectKey ?? "").toLowerCase() === key);
  return match?.projectRootPath ?? null;
}

/** Local root to create worktrees from, or null when the repo is not local or is excluded. */
export async function worktreeRepoRoot(paseo: PaseoApi, nameWithOwner: string): Promise<string | null> {
  if (!worktreesAllowed(nameWithOwner)) return null;
  return localRepoRoot(paseo, nameWithOwner);
}

/** An existing clone of the repo under reposDir() (matched by its origin remote), or null. */
export async function findLocalClone(nameWithOwner: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(reposDir());
  } catch {
    return null;
  }
  const wanted = nameWithOwner.toLowerCase();
  for (const name of names) {
    const dir = join(reposDir(), name);
    const remote = (await tryRun("git", ["remote", "get-url", "origin"], dir))?.trim().toLowerCase();
    if (!remote) continue;
    const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote);
    if (match?.[1] === wanted) return dir;
  }
  return null;
}

/** Registers the repo as a Paseo project, cloning it into reposDir() first if needed. Returns its root. */
export async function addRepoToPaseo(paseo: PaseoApi, nameWithOwner: string): Promise<string> {
  const existing = await localRepoRoot(paseo, nameWithOwner);
  if (existing) return existing;
  let dir = await findLocalClone(nameWithOwner);
  if (!dir) {
    dir = join(reposDir(), nameWithOwner.split("/")[1]);
    await run("gh", ["repo", "clone", nameWithOwner, dir]);
  }
  await paseo.workspaces.open(dir);
  return dir;
}
