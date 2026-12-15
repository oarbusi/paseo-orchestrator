import { createHash } from "node:crypto";
import { MAX_DIFF_CHARS } from "./config";
import { run, tryRun } from "./exec";

export interface WorkDiff {
  baseRef: string;
  branch: string;
  /** Unified diff of tracked changes vs the merge base (committed + uncommitted). */
  diff: string;
  stat: string;
  untracked: string[];
  fingerprint: string;
  truncated: boolean;
}

async function resolveBaseRef(cwd: string): Promise<string | null> {
  const originHead = await tryRun("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], cwd);
  if (originHead?.trim()) return originHead.trim();
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (await tryRun("git", ["rev-parse", "--verify", "--quiet", candidate], cwd)) return candidate;
  }
  return null;
}

/**
 * Whether the folder can have a PR at all: a git repo with at least one remote. Everything the
 * implementer flow ends in — pushing, `gh pr create`, PR babysitting — needs one, so folders
 * without it (local-only repos like the writing folders) get the loop without the PR steps.
 */
export async function remoteConfigured(cwd: string): Promise<boolean> {
  if (!(await tryRun("git", ["rev-parse", "--is-inside-work-tree"], cwd))) return false;
  const remotes = await tryRun("git", ["remote"], cwd);
  return Boolean(remotes?.trim());
}

/** Returns null when cwd is not a git repo or there is nothing to review. */
export async function collectWorkDiff(cwd: string): Promise<WorkDiff | null> {
  if (!(await tryRun("git", ["rev-parse", "--is-inside-work-tree"], cwd))) return null;
  const baseRef = await resolveBaseRef(cwd);
  if (!baseRef) return null;
  const mergeBase = (await run("git", ["merge-base", baseRef, "HEAD"], cwd)).trim();
  const branch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();
  const fullDiff = await run("git", ["diff", mergeBase], cwd);
  const stat = await run("git", ["diff", "--stat", mergeBase], cwd);
  const untracked = (await run("git", ["ls-files", "--others", "--exclude-standard"], cwd))
    .split("\n")
    .filter(Boolean);
  if (!fullDiff.trim() && untracked.length === 0) return null;

  const fingerprint = createHash("sha256")
    .update(fullDiff)
    .update("\0")
    .update(untracked.join("\n"))
    .digest("hex")
    .slice(0, 16);
  const truncated = fullDiff.length > MAX_DIFF_CHARS;
  return {
    baseRef,
    branch,
    diff: truncated ? "" : fullDiff,
    stat,
    untracked,
    fingerprint,
    truncated,
  };
}
