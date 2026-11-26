import type { PaseoApi } from "@getpaseo/client";
import { worktreesAllowed } from "./config";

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
