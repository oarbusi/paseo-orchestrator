import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_ID = "paseo-orchestrator";
/** Metadata key on agents. */
export const META = "orchestrator";

/** Profile names configured in Settings → host → Agents → Agent profiles. */
export const IMPLEMENTER_PROFILE = "Implementer";
export const REVIEWER_PROFILE = "Reviewer";

/** Automated review rounds before the loop stops and waits for a human. */
export const MAX_REVIEW_ROUNDS = 2;

/** Merged/closed reviews drop out of the All tab after this many days ("Show older" brings them back). */
export const ALL_TAB_CLOSED_DAYS = 14;
/** Merged/closed reviews are deleted from state after this many days; agreement stats are kept as totals. */
export const PRUNE_CLOSED_DAYS = 60;

/** Consecutive pushes while CI is failing before a babysitter is told to stop and ask. */
export const MAX_CI_FIX_ATTEMPTS = 3;

/** Diff characters embedded in a reviewer prompt; larger diffs get a stat + file list instead. */
export const MAX_DIFF_CHARS = 150_000;

/** Review-requested poller. */
export const POLL_INTERVAL_MS = 30 * 60 * 1000;
export const POLL_FIRST_DELAY_MS = 60 * 1000;
export const MAX_REVIEWS_PER_POLL = 3;

/** Authors treated as automation; their PRs are left for the HELP oncall. */
export function isBotAuthor(login: string, type?: string): boolean {
  if (type === "Bot") return true;
  return /\[bot\]$/i.test(login) || /bot$/i.test(login) || /^svc-/i.test(login);
}

/**
 * Repos too large for worktrees ("owner/name", case-insensitive). Requested reviews run diff-only,
 * and babysitting is refused.
 */
export const NO_WORKTREE_REPOS = ["your-org/your-repo"];

export function worktreesAllowed(nameWithOwner: string): boolean {
  return !NO_WORKTREE_REPOS.some((r) => r.toLowerCase() === nameWithOwner.toLowerCase());
}

/** Where your git clones live; scanned for existing clones and used for new ones. */
export const REPOS_DIR = join(homedir(), "Documents", "repositories");

/** Where reviewers for repos without a local clone run. */
export const FALLBACK_REVIEW_CWD = join(homedir(), "Documents", "ai-workspace");

export const STATE_DIR = join(homedir(), ".paseo", PLUGIN_ID);
export const STATE_FILE = join(STATE_DIR, "state.json");

/** The daemon's PATH may not include Homebrew. */
export const EXEC_ENV = {
  ...process.env,
  PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":"),
};
