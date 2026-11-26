import { appendFile, lstat, mkdir, readdir, readlink, stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { tryRun } from "./exec";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Untracked symlinks under the source checkout's `.claude/` (such as `skills -> ../.agents/skills`)
 * are not part of a new git worktree. Recreate each relative one whose target exists in the worktree.
 * Returns the links created.
 */
export async function mirrorClaudeSymlinks(sourceCheckout: string, worktree: string): Promise<string[]> {
  const sourceDir = join(sourceCheckout, ".claude");
  let entries: string[];
  try {
    entries = await readdir(sourceDir);
  } catch {
    return [];
  }
  const created: string[] = [];
  for (const name of entries) {
    const sourcePath = join(sourceDir, name);
    const info = await lstat(sourcePath);
    if (!info.isSymbolicLink()) continue;
    const target = await readlink(sourcePath);
    if (isAbsolute(target)) continue;
    const linkPath = join(worktree, ".claude", name);
    if (await isPresent(linkPath)) continue;
    if (!(await exists(resolve(join(worktree, ".claude"), target)))) continue;
    await mkdir(join(worktree, ".claude"), { recursive: true });
    await symlink(target, linkPath);
    // Keep the link out of `git status` so agents never commit it.
    const relative = `.claude/${name}`;
    if ((await tryRun("git", ["check-ignore", "-q", relative], worktree)) === null) {
      const common = (await tryRun("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree))?.trim();
      if (common) await appendFile(join(common, "info", "exclude"), `\n${relative}\n`);
    }
    created.push(`${linkPath} -> ${target}`);
  }
  return created;
}

/** The main checkout a linked worktree belongs to, or null. */
async function mainCheckoutOf(worktree: string): Promise<string | null> {
  const common = await tryRun("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], worktree);
  if (!common?.trim()) return null;
  const main = dirname(common.trim());
  return resolve(main) === resolve(worktree) ? null : main;
}

/** One-time repair for Paseo worktrees created before this hook existed. */
export async function backfillPaseoWorktrees(): Promise<void> {
  const root = join(homedir(), ".paseo", "worktrees");
  let groups: string[];
  try {
    groups = await readdir(root);
  } catch {
    return;
  }
  for (const group of groups) {
    let names: string[];
    try {
      names = await readdir(join(root, group));
    } catch {
      continue;
    }
    for (const name of names) {
      const worktree = join(root, group, name);
      const main = await mainCheckoutOf(worktree);
      if (!main) continue;
      const created = await mirrorClaudeSymlinks(main, worktree);
      for (const link of created) console.log(`[worktree-skills] backfilled ${link}`);
    }
  }
}

export function registerWorktreeSkills(server: PluginServerContext): Array<() => void> {
  return [
    server.addHook("worktree.create.after", async ({ worktree }) => {
      try {
        let created = await mirrorClaudeSymlinks(worktree.sourceCheckout, worktree.path);
        // The source may itself be a worktree without the links; fall back to the main checkout.
        const main = created.length ? null : await mainCheckoutOf(worktree.path);
        if (main) created = await mirrorClaudeSymlinks(main, worktree.path);
        for (const link of created) console.log(`[worktree-skills] ${link}`);
      } catch (error) {
        // Never block worktree creation over this.
        console.error("[worktree-skills] failed:", error);
      }
    }),
  ];
}
