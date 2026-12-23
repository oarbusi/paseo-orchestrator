import { mkdir, readFile, writeFile } from "node:fs/promises";
import { STATE_DIR, STATE_FILE } from "./config";

export interface ReviewedEntry {
  headSha: string | null;
  agentId: string;
  at: string;
  title?: string;
  author?: string;
  url?: string;
  /** Parsed from the reviewer's final message once it finishes. */
  suggestedAction?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  summary?: string;
  /** Finding counts parsed from the reviewer's FINDINGS line. */
  findings?: { blocker: number; major: number; minor: number; question: number };
  seenAt?: string;
  /** Set while no reviewer was started because the repo is not a Paseo project; agentId is "". */
  /**
   * Set while no reviewer was started (agentId is ""): the repo is not a Paseo project, or a bot PR
   * where the user is requested personally and wants to add context first, or automatic reviews are
   * off and the user has not started this one.
   */
  pending?: "not-in-paseo" | "awaiting-input" | "not-started";
  /** Context the user gave before starting the review. */
  userNotes?: string;
  /** Workspace the plugin created for this review (worktree), archived on merge/close. */
  workspaceId?: string;
  /** Set once the PR closed and the reviewer + workspace were archived (≈ when it closed). */
  cleanedAt?: string;
  /** Final GitHub state, saved at cleanup so finished PRs are never fetched again. */
  finalPrState?: "MERGED" | "CLOSED";
  /** Hidden by the user ("Hide" / "Clear closed"); kept until pruning so stats still count it. */
  hiddenAt?: string;
  /** Number of reviews run for this PR (1 = initial). */
  reviewCount?: number;
  /** The user's own latest submitted review state on GitHub, for calibration. */
  myAction?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  /** Draft (pending) GitHub review created from the findings. */
  draft?: { state: "drafting" | "drafted" | "failed"; url?: string; message?: string; at: string; summary?: string };
}

/** A PR opened by an implementer agent and watched by it. */
export interface BabysatEntry {
  agentId: string;
  workspaceId: string | null;
  url: string;
  repo: string;
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";
  isDraft: boolean;
  ci: "SUCCESS" | "FAILURE" | "PENDING" | "NONE";
  headSha: string;
  unaddressed: number | null;
  /** Consecutive pushes made while checks were failing. */
  ciFixAttempts: number;
  ciLimitNotified?: boolean;
  closedNotified?: boolean;
  updatedAt: string;
  /** When CI was first seen failing on a commit; used to wait for the run to finish (capped). */
  ciFailingSince?: { sha: string; at: string };
  /** Actionable triggers already delivered to the agent (e.g. "ci:<sha>", "c:<comment id>", "ready:<sha>"). */
  woken?: string[];
  /**
   * How to push when the worktree's local branch differs from the PR's head branch (Paseo renames
   * the local branch, e.g. "-1", when the PR branch is checked out in another worktree). null = plain push.
   */
  pushCommand?: string | null;
  /** Triggers waiting for the quiet period to end before one batched wake-up. */
  pendingWake?: { first: string; last: string; triggers: string[] };
}

export type Effort = "quick" | "medium" | "needs-detail" | "non-coding";

export interface TicketTriage {
  state: "pending" | "running" | "done" | "failed";
  agentId?: string;
  /** Temporary triage worktree (on the ticket's branch) and its repo root, removed when triage ends. */
  workspaceId?: string;
  root?: string;
  effort?: Effort;
  confidence?: "low" | "medium" | "high";
  repo?: string | null;
  summary?: string;
  approach?: string[];
  files?: string[];
  questions?: string[];
  /** Triage recommends "Plan first" (strong model, plan confirmed by the user, always reviewed). */
  planFirst?: boolean;
  planFirstReason?: string;
  /**
   * Non-coding tickets only: whether an agent can execute this end to end (a runbook of commands,
   * research, and a posted report) versus work that needs a human (decisions, access, coordination).
   * Undefined on triages from before the field existed — treated as "needs a human".
   */
  agentRunnable?: boolean;
  agentRunnableReason?: string;
  error?: string;
  /** Ticket `updated` timestamp the triage was based on; a newer ticket `updated` flags it "updated since triage" (never re-triaged automatically). */
  basedOn?: string;
}

export interface TicketEntry {
  key: string;
  url: string;
  rank: number;
  summary: string;
  type: string;
  priority: string;
  status: string;
  components: string[];
  updated: string;
  /** Repo from the component map, or null when the triage agent decides. */
  mappedRepo: string | null;
  triage: TicketTriage;
  /** `repo` is unset for "run" tickets: they execute in the orchestrator home workspace, not a worktree. */
  started?: { at: string; mode: "implement" | "plan" | "run"; agentId: string; workspaceId: string; repo?: string; jira: string; reportPostedAt?: string; reportUrl?: string };
  hiddenAt?: string;
}

export interface NonEpicState {
  status: "idle" | "fetching" | "triaging";
  runAt?: string;
  total?: number;
  error?: string;
  /** Keys in board rank order from the latest run. */
  order: string[];
  tickets: Record<string, TicketEntry>;
}

export interface OncallHelpItem {
  key: string;
  url: string;
  summary: string;
  status: string;
  priority: string;
  type: string;
  assignee: string | null;
  reporter: string | null;
  updated: string;
  /** Picked up manually by key (tracked regardless of status/assignee). */
  picked: boolean;
  /** Still in the live queue (or picked); false once it left both. */
  active: boolean;
}

export type OncallRecommendation = "reply" | "ask-info" | "repro" | "fix" | "none";

export interface OncallTriage {
  summary: string;
  waitingOn: "team" | "reporter" | "unclear";
  confidence: "low" | "medium" | "high";
  product: string;
  requiredInfo: Array<{ item: string; status: "provided" | "partial" | "missing" }>;
  analysis: string;
  reply: { destination: "jira" | "github"; target: string; body: string } | null;
  nextActions: string[];
  /** The one action the on-call engineer should take first. */
  recommendation: OncallRecommendation;
  recommendationReason: string;
  /** A self-contained brief a separate repro agent can execute, when a reproduction would settle the question. */
  repro: { prompt: string } | null;
  fixable: boolean;
  repo: string | null;
}

export type OncallJobKind = "help-triage" | "issue-triage" | "botpr-analysis" | "test-investigation" | "security-analysis" | "weekly-summary";

/** One item from the pre-send writing review of a HELP triage. */
export interface OncallReviewFinding {
  /** Stable across rounds for the same rule, location and quote. */
  id: string;
  source: "vale" | "self-review";
  /** Vale check name, or the self-review rule (cuts, framing, claims, accuracy…). */
  rule: string;
  severity: "blocker" | "high" | "medium" | "low";
  where: "analysis" | "reply";
  quote: string;
  issue: string;
  suggestion?: string;
  /** Line in the analysis or reply, for Vale findings. */
  line?: number;
}

export interface OncallReview {
  at: string;
  summary: string;
  findings: OncallReviewFinding[];
  /** Blocker/High, unsupported claims, and accuracy problems. Never auto-fixed. */
  forYou: OncallReviewFinding[];
  autoFixed: number;
  fixLog: string;
  valeBefore: number;
  valeAfter: number;
  /** Vale alerts left after the fix pass. */
  remainingVale: OncallReviewFinding[];
  clean: boolean;
}

/** What a security analysis says to do, parsed from its JSON verdict. */
export interface SecurityVerdict {
  /** fix = a bump or code change is needed; covered = an open PR already fixes it; dismiss = not exploitable here; none = nothing to do (e.g. already fixed); wait = no patched version yet. */
  action: "fix" | "covered" | "dismiss" | "none" | "wait";
  kind: "bump" | "code" | null;
  repo: string | null;
  summary: string;
  /** Exact fix: package from → to, command, files. */
  fix: string;
  coveredBy: string | null;
  alert: { type: "dependabot" | "code-scanning"; number: number } | null;
  dismissReason: string | null;
  dismissComment: string;
  risk: string;
  urgency: "now" | "this-week" | "can-wait";
}

/** What a bot-PR analysis says to do, parsed from its JSON verdict. */
export interface PrVerdict {
  /** merge = safe to approve and merge; fix = something needs changing first; wait = hold (upstream, release timing…). */
  recommendation: "merge" | "fix" | "wait";
  rationale: string;
}

export interface OncallJob {
  id: string;
  kind: OncallJobKind;
  /** HELP key, GitHub URL, run URL… */
  target: string;
  title: string;
  state: "running" | "done" | "failed";
  agentId?: string;
  /** While running: what the job is doing after the first answer. */
  stage?: "reviewing" | "fixing";
  /** Internal guard: a follow-up turn of the same job is in flight. */
  reviewing?: boolean;
  /** Pre-send writing review of a HELP triage. */
  review?: OncallReview;
  /** Version the job was based on (ticket updated time, CI state…); a change re-runs auto jobs. */
  basedOn?: string;
  startedAt: string;
  text?: string;
  triage?: OncallTriage;
  error?: string;
  posted?: { url: string; at: string };
  fix?: { agentId: string; branch: string; at: string };
  /** A repro agent spawned from the triage, linked back to this job. */
  repro?: { agentId: string; branch: string | null; at: string; state: "running" | "done" | "failed"; result?: string; error?: string };
  /** A short info request was posted on the ticket (separate from the drafted reply). */
  infoAsked?: { at: string; url: string };
  /** The internal CLOUDP tracking ticket created from this triage. */
  cloudpD?: { key: string; url: string; at: string };
  merged?: { at: string; message: string };
  verdict?: SecurityVerdict;
  prVerdict?: PrVerdict;
  dismissed?: { at: string; url: string };
}

export interface OncallState {
  /** Mondays (YYYY-MM-DD) of weeks the user is on call. */
  weeks: string[];
  /** Extra coverage windows (ISO datetimes), e.g. covering for a teammate. */
  covers: Array<{ from: string; until: string }>;
  picked: string[];
  help: { lastPoll?: string; error?: string; items: Record<string, OncallHelpItem> };
  dashboard?: { fetchedAt: string; updated: string | null; sha: string | null; error?: string };
  jobs: Record<string, OncallJob>;
  /** Manual duty checkboxes per on-call week (Monday → duty index → done). */
  duties: Record<string, Record<string, boolean>>;
  /** What happened, for the weekly summary. */
  activity: Array<{ at: string; text: string }>;
  /** Linked GitHub issues the team is already handling (reason), refreshed on each dashboard sync. */
  issueHandled?: Record<string, { reason: string | null; at: string }>;
}

export type DocType = "tech-design" | "scope" | "free-form";
export type DocLength = "short" | "medium" | "long";
export type DocStage = "gathering" | "drafting" | "reviewing" | "fixing" | "perspectives" | "ready" | "revising" | "publishing" | "pulling" | "commenting" | "failed" | "stopped";
export type DocSeverity = "blocker" | "high" | "medium" | "low";

export interface DocFinding {
  /** Stable across rounds for the same quote and rule, so dismissals stick. */
  id: string;
  source: "vale" | "self-review";
  /** Vale check name, or the self-review rule (cuts, framing, omissions, craft, ai-tells, claims, structure). */
  rule: string;
  severity: DocSeverity;
  quote: string;
  issue: string;
  suggestion?: string;
  line?: number;
}

export interface DocRound {
  n: number;
  at: string;
  valeAlerts: number;
  findings: number;
  autoFixed: number;
  forYou: number;
  words: number;
  /** Commit after this round's fixes. */
  commit?: string;
  /** What the writer said it changed. */
  fixLog?: string;
}

/** A queued writer step. `at` identifies it (and, for "revise", its entry in `revisions`). */
export interface DocJob {
  at: string;
  kind: "revise" | "publish" | "comments" | "pull";
  instruction?: string;
  findingId?: string;
}

export interface DocEntry {
  slug: string;
  title: string;
  type: DocType;
  audience: string;
  length: DocLength;
  thinking: string;
  sources: string[];
  existingDoc?: string;
  dir: string;
  createdAt: string;
  updatedAt: string;
  stage: DocStage;
  /** Human-readable progress, e.g. "Round 2/3: writer fixing 7 items". */
  detail?: string;
  error?: string;
  maxRounds: number;
  agents: { researcher?: string; writer?: string; reviewers?: string[] };
  rounds: DocRound[];
  /** Blocker/High findings and unsupported claims from the latest review: never auto-fixed. */
  forYou: DocFinding[];
  dismissed: string[];
  /** Every For-you finding seen, so dismissed ones can be shown to later reviewers. */
  forYouHistory?: DocFinding[];
  /** Vale alert ids sent to the writer last round, and ones it left unchanged (not sent again). */
  valeSent?: string[];
  /** Perspectives review: independent reader personas plus a synthesis (reported, never applied). */
  perspectives?: { state: "running" | "done" | "failed"; at: string; personas: Array<{ name: string; who: string }>; synthesis?: string; error?: string };
  /** The published Google Doc. `imported`: the doc already existed and its content became the draft. */
  google?: { docId: string; url: string; publishedAt: string; imported?: boolean };
  /** Comment resolutions from "Process comments", newest last. */
  comments?: Array<{ commentId: string; author: string; comment: string; quote: string; action: "suggested" | "not-changed"; explanation: string; at: string }>;
  commentsProcessedAt?: string;
  /** Fix it / Ask the writer requests, newest last. */
  revisions?: Array<{ at: string; instruction: string; findingId?: string; quote?: string; reply?: string; commit?: string; state: "queued" | "running" | "done" | "failed" | "skipped" }>;
  /** Writer steps clicked while the doc was busy, oldest first; each runs when the one before it finishes. */
  queue?: DocJob[];
  valeDeclined?: string[];
  words?: number;
  hiddenAt?: string;
  /** Bumped on every (re)start; a stale pipeline run stops when it no longer matches. */
  runId: string;
}

export interface PollerState {
  /** Keyed by "owner/repo#number". */
  reviewed: Record<string, ReviewedEntry>;
  /** Keyed by implementer agent id. */
  babysat: Record<string, BabysatEntry>;
  /** Reviewer-vs-you agreement for entries already pruned; monthly buckets keep the trend. */
  calibration: { compared: number; agreed: number; monthly?: Record<string, { compared: number; agreed: number }> };
  nonEpic: NonEpicState;
  oncall: OncallState;
  /** Docs page, keyed by slug. */
  docs: Record<string, DocEntry>;
  /** Workspaces the plugin keeps for grouping agents ("home:oncall", "doc:<slug>", …) → workspace id. */
  workspaces?: Record<string, string>;
}

const EMPTY_ONCALL: OncallState = { weeks: [], covers: [], picked: [], help: { items: {} }, jobs: {}, duties: {}, activity: [] };

const EMPTY_NON_EPIC: NonEpicState = { status: "idle", order: [], tickets: {} };

const RECOMMENDATIONS: OncallRecommendation[] = ["reply", "ask-info", "repro", "fix", "none"];

/** Backfills triage fields added after the first triages were persisted (recommendation, recommendationReason, repro). */
function migrateOncallJobs(oncall: OncallState): void {
  for (const job of Object.values(oncall.jobs)) {
    if (!job.triage) continue;
    const t = job.triage as Partial<OncallTriage>;
    job.triage = {
      ...t,
      recommendation: RECOMMENDATIONS.includes(t.recommendation as OncallRecommendation) ? (t.recommendation as OncallRecommendation) : "none",
      recommendationReason: t.recommendationReason ?? "",
      repro: t.repro ?? null,
    } as OncallTriage;
  }
}

export async function loadState(): Promise<PollerState> {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, "utf8")) as Partial<PollerState>;
    const oncall: OncallState = { ...EMPTY_ONCALL, ...(parsed.oncall ?? {}) };
    migrateOncallJobs(oncall);
    return {
      reviewed: parsed.reviewed ?? {},
      babysat: parsed.babysat ?? {},
      calibration: parsed.calibration ?? { compared: 0, agreed: 0 },
      nonEpic: { ...EMPTY_NON_EPIC, ...(parsed.nonEpic ?? {}) },
      oncall,
      docs: parsed.docs ?? {},
      workspaces: parsed.workspaces ?? {},
    };
  } catch {
    return { reviewed: {}, babysat: {}, calibration: { compared: 0, agreed: 0 }, nonEpic: { ...EMPTY_NON_EPIC }, oncall: { ...EMPTY_ONCALL }, docs: {} };
  }
}

/** Serialize read-modify-write cycles within this process. */
let queue: Promise<unknown> = Promise.resolve();

export function updateState<T>(mutate: (state: PollerState) => T | Promise<T>): Promise<T> {
  const next = queue.then(async () => {
    const state = await loadState();
    const result = await mutate(state);
    await saveState(state);
    return result;
  });
  queue = next.catch(() => undefined);
  return next;
}

export async function updateEntry(key: string, patch: Partial<ReviewedEntry> | ((e: ReviewedEntry) => void)): Promise<void> {
  await updateState((state) => {
    const entry = state.reviewed[key];
    if (!entry) return;
    if (typeof patch === "function") patch(entry);
    else Object.assign(entry, patch);
  });
}

export async function saveState(state: PollerState): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

const AGREE: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };

export function agrees(entry: ReviewedEntry): boolean | null {
  if (!entry.suggestedAction || !entry.myAction) return null;
  return AGREE[entry.suggestedAction] === entry.myAction;
}

/** Deletes reviews closed more than `days` ago (and closed babysat PRs), folding agreement into totals. */
export async function pruneClosed(days: number): Promise<number> {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return updateState((state) => {
    let pruned = 0;
    for (const [key, entry] of Object.entries(state.reviewed)) {
      if (!entry.cleanedAt || new Date(entry.cleanedAt).getTime() > cutoff) continue;
      const agreed = agrees(entry);
      if (agreed !== null) {
        state.calibration.compared += 1;
        if (agreed) state.calibration.agreed += 1;
        // Bucket by the review's month so the visible trend survives pruning.
        const monthly = (state.calibration.monthly ??= {});
        const month = (monthly[entry.at.slice(0, 7)] ??= { compared: 0, agreed: 0 });
        month.compared += 1;
        if (agreed) month.agreed += 1;
      }
      delete state.reviewed[key];
      pruned += 1;
    }
    for (const [id, entry] of Object.entries(state.babysat)) {
      if (entry.state !== "OPEN" && new Date(entry.updatedAt).getTime() <= cutoff) {
        delete state.babysat[id];
        pruned += 1;
      }
    }
    return pruned;
  });
}
