import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PLUGIN_ID = "paseo-orchestrator";
/** Metadata key on agents. */
export const META = "orchestrator";

export const STATE_DIR = join(homedir(), ".paseo", PLUGIN_ID);
export const STATE_FILE = join(STATE_DIR, "state.json");

/** Team-wide values (Jira base/projects, board and quick-filter IDs, component map, template repo, on-call settings), loaded from `team.json` in the state dir — see `team.example.json`. */
export interface NonEpicConfig {
  boardId: number;
  quickFilterId: number;
  column: string;
  inProgressStatus: string;
}
export interface OncallConfig {
  startHour: number;
  endHour: number;
  boardId: number;
  helpQuickFilterId: number;
  /** Board columns that mean "not picked up yet". */
  columns: string[];
  /** Team account tickets may be assigned to while unowned. */
  teamAssignee: string;
  triageLabel: string;
  pollIntervalMs: number;
  dashboardRepo: string;
  dashboardPath: string;
  triagePolicyPath: string;
  dependencySkillPath: string;
  /** Team members' GitHub logins and bot logins. */
  teamConfigPath: string;
  /** Bot PR buckets that may be approved and merged in one click when CI passes. */
  safeBuckets: string[];
  /** Project and issue type for internal tracking tickets created from HELP triages. */
  cloudpDProject: string;
  cloudpDIssueType: string;
}
export interface DocsConfig {
  /** Repo holding the team's doc-template skills, read live via `gh api`. */
  templateRepo: string;
  /** Doc type → skill file path in that repo. */
  templateSkills: Record<string, string>;
}

interface TeamFile {
  jira?: { base?: string; projects?: string[] };
  nonEpic?: Partial<NonEpicConfig>;
  oncall?: Partial<OncallConfig>;
  componentRepos?: Record<string, string>;
  docs?: Partial<DocsConfig>;
}

function loadTeamFile(): TeamFile {
  try {
    return JSON.parse(readFileSync(join(STATE_DIR, "team.json"), "utf8")) as TeamFile;
  } catch {
    return {};
  }
}
const team = loadTeamFile();

/** Profile names configured in Settings → host → Agents → Agent profiles. */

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



/** Jira (Data Center). The PAT lives in the macOS Keychain under this service name. */
export const JIRA_BASE = team.jira?.base ?? "";
export const JIRA_KEYCHAIN_SERVICE = "paseo-jira";
/** Projects the agents' read-only Jira MCP is allowed to see. Enforced server-side. */
export const JIRA_PROJECTS: readonly string[] = team.jira?.projects ?? [];

/** Non-epic weeks: board, quick filter and column to pull from (every ticket in the column is triaged). */
export const NON_EPIC: NonEpicConfig = {
  boardId: 0,
  quickFilterId: 0,
  column: "Ready for Work",
  inProgressStatus: "In Progress",
  ...team.nonEpic,
};

/** Jira component → GitHub repo. Tickets with no mapped component (or several) let the triage agent decide. */
export const COMPONENT_REPOS: Record<string, string> = { ...team.componentRepos };

/** On-call (HELP rota). */
export const ONCALL: OncallConfig = {
  /** Mon–Fri working hours, local time. */
  startHour: 9,
  endHour: 18,
  boardId: 0,
  helpQuickFilterId: 0,
  columns: ["Needs Triage", "Ready for Work"],
  teamAssignee: "",
  triageLabel: "",
  pollIntervalMs: 30 * 60 * 1000,
  dashboardRepo: "",
  dashboardPath: "oncall/generated/dashboard.md",
  triagePolicyPath: "oncall/skills/oncall-triage/references/triage-policy.md",
  dependencySkillPath: "oncall/skills/oncall-dependency-prs/SKILL.md",
  teamConfigPath: "oncall/config.json",
  safeBuckets: ["safe", "easy"],
  cloudpDProject: "CLOUDP",
  cloudpDIssueType: "Task",
  ...team.oncall,
};

/** Doc templates, read live from the team's skills repo (cached for an hour). */
export const DOC_TEMPLATES: DocsConfig = {
  templateRepo: "",
  templateSkills: {},
  ...team.docs,
};



/** The daemon's PATH may not include Homebrew. */
export const EXEC_ENV = {
  ...process.env,
  PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":"),
};
