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
export const ALL_TAB_CLOSED_DAYS = 5;
/** Merged/closed reviews are deleted from state after this many days; agreement stats are kept as totals. */
export const PRUNE_CLOSED_DAYS = 14;

/** Babysitting: how often the plugin checks watched PRs, and how it batches wake-ups. */
export const WATCH_INTERVAL_MS = 5 * 60 * 1000;
/** Quiet period after the latest actionable change before the agent is woken (restarts on each change). */
export const WAKE_DEBOUNCE_MS = 5 * 60 * 1000;
/** Upper bound from the first change, so a steady trickle of events still wakes the agent. */
export const WAKE_MAX_WAIT_MS = 15 * 60 * 1000;
/**
 * A CI failure only wakes the agent once every check has finished, so it sees all failures at once.
 * Slow suites still wake it this long after the first failure was seen.
 */
export const CI_FAILURE_MAX_WAIT_MS = 30 * 60 * 1000;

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
export const NO_WORKTREE_REPOS = ["10gen/mms"];

export function worktreesAllowed(nameWithOwner: string): boolean {
  return !NO_WORKTREE_REPOS.some((r) => r.toLowerCase() === nameWithOwner.toLowerCase());
}

/** Where your git clones live; scanned for existing clones and used for new ones. */
export const REPOS_DIR = join(homedir(), "Documents", "repositories");

/** Jira (Data Center). The PAT lives in the macOS Keychain under this service name. */
export const JIRA_BASE = "https://jira.mongodb.org";
export const JIRA_KEYCHAIN_SERVICE = "paseo-jira";

/** Non-epic weeks: board, quick filter and column to pull from, and how many tickets to triage. */
export const NON_EPIC = {
  boardId: 2826,
  quickFilterId: 23879,
  column: "Ready for Work",
  limit: 10,
  inProgressStatus: "In Progress",
};

/** Jira component → GitHub repo. Tickets with no mapped component (or several) let the triage agent decide. */
export const COMPONENT_REPOS: Record<string, string> = {
  Terraform: "mongodb/terraform-provider-mongodbatlas",
  "SDKs for Atlas Administrative API": "mongodb/atlas-sdk-go",
  CloudFormation: "mongodb/mongodbatlas-cloudformation-resources",
  "CloudFormation-PI": "mongodb/mongodbatlas-cloudformation-resources",
};

/** On-call (HELP rota). */
export const ONCALL = {
  /** Mon–Fri working hours, local time. */
  startHour: 9,
  endHour: 18,
  boardId: 2826,
  helpQuickFilterId: 23880,
  /** Board columns that mean "not picked up yet". */
  columns: ["Needs Triage", "Ready for Work"],
  /** Team account tickets may be assigned to while unowned. */
  teamAssignee: "apix-devops-integrations-escalation",
  triageLabel: "apix-ai-triage",
  pollIntervalMs: 30 * 60 * 1000,
  dashboardRepo: "mongodb-labs/apix-ai",
  dashboardPath: "oncall/generated/dashboard.md",
  triagePolicyPath: "oncall/skills/oncall-triage/references/triage-policy.md",
  dependencySkillPath: "oncall/skills/oncall-dependency-prs/SKILL.md",
  /** Team members' GitHub logins and bot logins. */
  teamConfigPath: "oncall/config.json",
  /** Bot PR buckets that may be approved and merged in one click when CI passes. */
  safeBuckets: ["safe", "easy"],
};

export const RESEARCHER_PROFILE = "Researcher";
export const PLANNER_PROFILE = "Planner";

/** Where reviewers for repos without a local clone run. */
export const FALLBACK_REVIEW_CWD = join(homedir(), "Documents", "ai-workspace");

export const STATE_DIR = join(homedir(), ".paseo", PLUGIN_ID);
export const STATE_FILE = join(STATE_DIR, "state.json");

/** The daemon's PATH may not include Homebrew. */
export const EXEC_ENV = {
  ...process.env,
  PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":"),
};
