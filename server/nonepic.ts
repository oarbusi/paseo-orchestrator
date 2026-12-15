import { homeWorkspace } from "./home-workspace";
import { profileName, reposDir, scratchDir, worktreesAllowed } from "./settings";
import type { PaseoApi } from "@getpaseo/client";
import { existsSync } from "node:fs";
import { COMPONENT_REPOS, META, NON_EPIC } from "./config";
import { tryRun } from "./exec";
import { rollupCi } from "./github";
import { extractJsonObject } from "./json";
import { addComment, assignToMe, getTicket, topColumnTickets, transitionTo, type JiraTicket } from "./jira";
import { notify } from "./notify";
import { agentConfigFromProfile, findProfile } from "./profiles";
import { addRepoToPaseo, findLocalClone, localRepoRoot } from "./projects";
import { implementTicketPrompt, planFirstTicketPrompt, runTicketPrompt, triagePrompt } from "./prompts";
import { loadState, updateState, type Effort, type TicketEntry, type TicketTriage } from "./state";

function mappedRepo(components: string[]): string | null {
  const repos = [...new Set(components.map((c) => COMPONENT_REPOS[c]).filter(Boolean))];
  return repos.length === 1 ? repos[0] : null;
}

async function defaultBranch(root: string): Promise<string> {
  const head = (await tryRun("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root))?.trim();
  return head ? head.replace(/^origin\//, "") : "master";
}

/** True when the local branch exists and has no commits beyond origin/<base> (safe to delete). */
async function branchIsDisposable(root: string, branch: string, base: string): Promise<boolean | null> {
  if ((await tryRun("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root)) === null) return null;
  const ahead = (await tryRun("git", ["rev-list", "--count", `origin/${base}..refs/heads/${branch}`], root))?.trim();
  return ahead === "0";
}

/**
 * A worktree workspace on the ticket's branch (always the Jira key). A leftover branch with no commits
 * of its own is recreated from the latest default branch; one with work on it is checked out as is.
 */
export async function ticketWorktree(paseo: PaseoApi, root: string, key: string, title: string) {
  const base = await defaultBranch(root);
  await tryRun("git", ["fetch", "origin", base], root);
  const disposable = await branchIsDisposable(root, key, base);
  if (disposable === true) {
    await tryRun("git", ["worktree", "prune"], root);
    await tryRun("git", ["branch", "-D", key], root);
  }
  const source =
    disposable === false
      ? ({ kind: "worktree", cwd: root, action: "checkout", refName: key } as const)
      : ({ kind: "worktree", cwd: root, action: "branch-off", baseBranch: base, branchName: key } as const);
  const workspace = await paseo.workspaces.create({ title: title.slice(0, 80), source });
  return { workspace, base, reusedBranch: disposable === false };
}

/** Archive a triage worktree and delete its branch if triage left it without commits. */
async function disposeTriageWorktree(paseo: PaseoApi, workspaceId: string, root: string | null, key: string): Promise<void> {
  await paseo.workspaces.archive(workspaceId).catch((e) => console.error(`[nonepic] archive triage ${key}:`, e));
  if (!root) return;
  const base = await defaultBranch(root);
  if ((await branchIsDisposable(root, key, base)) === true) {
    await tryRun("git", ["worktree", "prune"], root);
    await tryRun("git", ["branch", "-D", key], root);
  }
}

/**
 * Where a triage agent reads code: a temporary worktree on the ticket's branch when the repo is a
 * Paseo project, else an existing clone (read-only), else the fallback dir.
 */
async function triageLocation(
  paseo: PaseoApi,
  repo: string | null,
  key: string,
): Promise<{ workspaceId?: string; root?: string; cwd: string; note: string }> {
  const fallbackNote = `Local clones live under ${reposDir()}; read them directly, or use read-only gh commands.`;
  if (!repo) return { cwd: scratchDir(), note: fallbackNote };
  const root = worktreesAllowed(repo) ? await localRepoRoot(paseo, repo) : null;
  if (root) {
    const { workspace, base, reusedBranch } = await ticketWorktree(paseo, root, key, `Triage ${key}`);
    return {
      workspaceId: workspace.id,
      root,
      cwd: workspace.directory ?? root,
      note: reusedBranch
        ? `Your working directory is ${repo} on the existing branch ${key} (it already has commits).`
        : `Your working directory is a clean checkout of ${repo} at origin/${base}.`,
    };
  }
  const clone = await findLocalClone(repo);
  if (clone) {
    return { cwd: scratchDir(), note: `A clone of ${repo} is at ${clone} (it may not be on the default branch; prefer \`git -C ${clone} show origin/HEAD:<path>\`).` };
  }
  return { cwd: scratchDir(), note: `There is no local clone of ${repo}; use read-only gh commands to browse it. ${fallbackNote}` };
}

async function launchTriage(
  paseo: PaseoApi,
  ticket: JiraTicket,
  rank: number,
): Promise<{ agentId: string; workspaceId?: string; root?: string }> {
  const profile = await findProfile(paseo, profileName("researcher"));
  if (!profile) throw new Error(`No agent profile named "${profileName("researcher")}".`);
  const repo = mappedRepo(ticket.components);
  const location = await triageLocation(paseo, repo, ticket.key);
  const options = {
    config: agentConfigFromProfile(profile),
    title: `Triage ${ticket.key}`.slice(0, 60),
    prompt: triagePrompt({ ticket, rank, repo, repoSource: repo ? "component" : "agent", cwdNote: location.note }),
    labels: { role: "triage" },
    metadata: { [META]: { role: "triage", ticket: ticket.key } },
    background: true,
  };
  try {
    const workspaceId = location.workspaceId ?? (await homeWorkspace(paseo, "orchestrator"));
    const agent = await paseo.workspaces.ref(workspaceId).agents.create(options);
    return { agentId: agent.id, workspaceId: location.workspaceId, root: location.root };
  } catch (error) {
    if (location.workspaceId) await disposeTriageWorktree(paseo, location.workspaceId, location.root ?? null, ticket.key);
    throw error;
  }
}

async function setTriage(key: string, patch: Partial<TicketTriage>): Promise<void> {
  await updateState((s) => {
    const entry = s.nonEpic.tickets[key];
    if (entry) entry.triage = { ...entry.triage, ...patch };
  });
}

async function finishIfDone(): Promise<void> {
  const done = await updateState((s) => {
    const ne = s.nonEpic;
    if (ne.status !== "triaging") return null;
    const current = ne.order.map((k) => ne.tickets[k]).filter(Boolean);
    if (current.some((t) => t.triage.state === "running" || t.triage.state === "pending")) return null;
    ne.status = "idle";
    return current;
  });
  if (!done) return;
  const quick = done.filter((t) => t.triage.effort === "quick").length;
  await notify("Non-epic triage ready", `${done.length} tickets triaged, ${quick} quick win${quick === 1 ? "" : "s"}.`, `nonepic:${Date.now()}`);
}

/** Pulls every Ready for Work ticket and triages the ones never triaged, in parallel. Triaged tickets are only re-triaged on request (see `retriage`). */
export async function runTriage(paseo: PaseoApi): Promise<{ started: boolean; message: string }> {
  const proceed = await updateState((s) => {
    if (s.nonEpic.status !== "idle") return false;
    s.nonEpic.status = "fetching";
    s.nonEpic.error = undefined;
    return true;
  });
  if (!proceed) return { started: false, message: "A triage run is already in progress." };

  let tickets: JiraTicket[];
  let total: number;
  try {
    ({ tickets, total } = await topColumnTickets(NON_EPIC));
  } catch (error) {
    await updateState((s) => {
      s.nonEpic.status = "idle";
      s.nonEpic.error = (error as Error).message;
    });
    return { started: false, message: (error as Error).message };
  }

  const toTriage: Array<{ ticket: JiraTicket; rank: number }> = [];
  await updateState((s) => {
    const ne = s.nonEpic;
    ne.order = tickets.map((t) => t.key);
    ne.total = total;
    ne.runAt = new Date().toISOString();
    tickets.forEach((t, i) => {
      const previous = ne.tickets[t.key];
      const keep = previous?.triage.state === "done";
      ne.tickets[t.key] = {
        key: t.key,
        url: t.url,
        rank: i + 1,
        summary: t.summary,
        type: t.type,
        priority: t.priority,
        status: t.status,
        components: t.components,
        updated: t.updated,
        mappedRepo: mappedRepo(t.components),
        triage: keep ? previous.triage : { state: "pending", basedOn: t.updated },
        started: previous?.started,
        hiddenAt: previous?.hiddenAt,
      };
      if (!keep && !previous?.started) toTriage.push({ ticket: t, rank: i + 1 });
    });
    // Drop tickets that left the queue and were never started.
    for (const key of Object.keys(ne.tickets)) {
      if (!ne.order.includes(key) && !ne.tickets[key].started) delete ne.tickets[key];
    }
    ne.status = toTriage.length ? "triaging" : "idle";
  });

  await Promise.all(
    toTriage.map(async ({ ticket, rank }) => {
      try {
        const launched = await launchTriage(paseo, ticket, rank);
        await setTriage(ticket.key, { state: "running", agentId: launched.agentId, workspaceId: launched.workspaceId, root: launched.root });
      } catch (error) {
        await setTriage(ticket.key, { state: "failed", error: (error as Error).message });
      }
    }),
  );
  await finishIfDone();
  const kept = tickets.length - toTriage.length;
  return {
    started: true,
    message: `Pulled ${tickets.length} of ${total} tickets; triaging ${toTriage.length}${kept ? `, ${kept} already triaged` : ""}.`,
  };
}

export async function retriage(paseo: PaseoApi, key: string): Promise<{ started: boolean; message: string }> {
  const entry = (await loadState()).nonEpic.tickets[key];
  if (!entry) return { started: false, message: "Unknown ticket." };
  const ticket = await getTicket(key);
  const launched = await launchTriage(paseo, ticket, entry.rank);
  await updateState((s) => {
    const t = s.nonEpic.tickets[key];
    if (t) t.updated = ticket.updated;
    if (t) t.triage = { state: "running", agentId: launched.agentId, workspaceId: launched.workspaceId, root: launched.root, basedOn: ticket.updated };
    if (s.nonEpic.status === "idle") s.nonEpic.status = "triaging";
  });
  return { started: true, message: `Re-triaging ${key}.` };
}

const EFFORTS: Effort[] = ["quick", "medium", "needs-detail", "non-coding"];

export function parseTriage(text: string): Partial<TicketTriage> {
  const raw = extractJsonObject(text, "effort");
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const effort = EFFORTS.includes(raw.effort as Effort) ? (raw.effort as Effort) : "needs-detail";
  const confidence = ["low", "medium", "high"].includes(raw.confidence as string) ? (raw.confidence as TicketTriage["confidence"]) : "low";
  const repo = typeof raw.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(raw.repo) ? raw.repo : null;
  return {
    effort,
    confidence,
    repo,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    approach: list(raw.approach),
    files: list(raw.files),
    questions: list(raw.questions),
    agentRunnable: effort === "non-coding" ? raw.agentRunnable === true : undefined,
    agentRunnableReason: typeof raw.agentRunnableReason === "string" ? raw.agentRunnableReason : undefined,
    planFirst: raw.planFirst === true || effort === "needs-detail",
    planFirstReason: typeof raw.planFirstReason === "string" ? raw.planFirstReason : effort === "needs-detail" ? "requirements need detail" : "",
  };
}

/** Called from the turn hook when a triage agent finishes. */
export async function onTriageDone(paseo: PaseoApi, agentId: string, key: string, text: string | null, ok: boolean): Promise<void> {
  const entry = (await loadState()).nonEpic.tickets[key];
  // First completion only; later turns are the user chatting with the (unarchived) triage session.
  if (!entry || entry.triage.agentId !== agentId || entry.triage.state !== "running") return;
  if (!ok || !text) {
    await setTriage(key, { state: "failed", error: "Triage agent did not finish." });
  } else {
    try {
      await setTriage(key, { ...parseTriage(text), state: "done", error: undefined });
    } catch (error) {
      await setTriage(key, { state: "failed", error: (error as Error).message });
    }
  }
  await paseo.agents.ref(agentId).archive().catch(() => undefined);
  if (entry.triage.workspaceId) await disposeTriageWorktree(paseo, entry.triage.workspaceId, entry.triage.root ?? null, key);
  await setTriage(key, { workspaceId: undefined, root: undefined });
  await finishIfDone();
}

/** The mode triage recommends: "plan" for needs-detail or when triage flagged the ticket as risky. */
export function recommendedMode(triage: TicketTriage): "implement" | "plan" {
  return triage.effort === "needs-detail" || triage.planFirst ? "plan" : "implement";
}

/** Called from the turn hook when a runner agent finishes: posts its final report to the ticket (first completion only). */
export async function onRunnerDone(paseo: PaseoApi, agentId: string, key: string, text: string | null, ok: boolean): Promise<void> {
  const entry = (await loadState()).nonEpic.tickets[key];
  if (!entry?.started || entry.started.agentId !== agentId || entry.started.reportPostedAt) return;
  if (!ok || !text) {
    await notify(`${key} run failed`, "The runner did not finish cleanly. Open the agent to see where it stopped.", `runner:${key}`);
    return;
  }
  try {
    const url = await addComment(key, text);
    await updateState((s) => {
      const t = s.nonEpic.tickets[key];
      if (t?.started && t.started.agentId === agentId) {
        t.started.reportPostedAt = new Date().toISOString();
        t.started.reportUrl = url;
      }
    });
    await notify(`${key} run finished`, "Results posted on the ticket. Review and share in the Slack channel the ticket names.", `runner:${key}`);
  } catch (error) {
    console.error(`[nonepic] post runner report ${key}:`, error);
    await notify(`${key} run finished`, `Could not post the report to Jira: ${(error as Error).message}`, `runner:${key}`);
  }
}

/**
 * Non-coding, agent-runnable ticket: no worktree and no PR. The implementer profile executes the
 * runbook in the orchestrator home workspace; its final report is posted to the ticket when it ends.
 */
async function startRun(paseo: PaseoApi, key: string, entry: TicketEntry): Promise<{ started: boolean; message: string; agentId?: string }> {
  const reason = entry.triage.agentRunnableReason;
  if (entry.triage.agentRunnable !== true) {
    return { started: false, message: `Triage marked this non-coding work that needs a human${reason ? `: ${reason}` : "."} Re-triage if that has changed.` };
  }
  const profile = await findProfile(paseo, profileName("implementer"));
  if (!profile) return { started: false, message: `No agent profile named "${profileName("implementer")}".` };

  const ticket = await getTicket(key);
  await assignToMe(key);
  const moved = await transitionTo(key, NON_EPIC.inProgressStatus);
  const jiraNote = moved ? `assigned to you and moved to ${NON_EPIC.inProgressStatus}` : `assigned to you (no "${NON_EPIC.inProgressStatus}" transition available)`;

  const workspaceId = await homeWorkspace(paseo, "orchestrator");
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: agentConfigFromProfile(profile),
    title: `${key} (run): ${ticket.summary}`.slice(0, 60),
    prompt: runTicketPrompt({ ticket, triage: entry.triage }),
    labels: { role: "runner", ticket: key },
    metadata: { [META]: { role: "runner", ticket: key } },
    background: true,
  });

  await updateState((s) => {
    const t = s.nonEpic.tickets[key];
    if (t) t.started = { at: new Date().toISOString(), mode: "run", agentId: agent.id, workspaceId, jira: jiraNote };
  });
  return {
    started: true,
    message: `${key} ${jiraNote}; runner started — no PR expected, its report is posted to the ticket when it finishes.`,
    agentId: agent.id,
  };
}

/**
 * Assigns the ticket, moves it to In Progress, and starts an agent in a worktree on the Jira-key branch:
 * "implement" = the Implementer works directly; "plan" = the strong Planner profile plans, waits for the
 * user's OK, then implements in the same session and is always reviewed before the draft PR.
 * Non-coding tickets that triage judged agent-runnable always "run" instead (no repo, no PR).
 */
export async function startTicket(paseo: PaseoApi, key: string, requestedMode?: "implement" | "plan" | "run"): Promise<{ started: boolean; message: string; agentId?: string }> {
  const entry: TicketEntry | undefined = (await loadState()).nonEpic.tickets[key];
  if (!entry) return { started: false, message: "Unknown ticket." };
  if (entry.started) return { started: false, message: "Already started.", agentId: entry.started.agentId };
  if (entry.triage.state !== "done") return { started: false, message: "Triage has not finished for this ticket." };
  if (entry.triage.effort === "non-coding" || requestedMode === "run") {
    if (requestedMode === "implement" || requestedMode === "plan") {
      return { started: false, message: `${key} is triaged non-coding; it can only run (no PR).` };
    }
    return startRun(paseo, key, entry);
  }
  const repo = entry.triage.repo ?? entry.mappedRepo;
  if (!repo) return { started: false, message: "Triage could not tell which repo this belongs to. Re-triage or start it manually." };
  if (!worktreesAllowed(repo)) return { started: false, message: `${repo} is excluded from worktrees.` };

  const planFirst = (requestedMode ?? recommendedMode(entry.triage)) === "plan";
  const profile = await findProfile(paseo, profileName(planFirst ? "planner" : "implementer"));
  if (!profile) return { started: false, message: `No agent profile named "${profileName(planFirst ? "planner" : "implementer")}".` };

  const ticket = await getTicket(key);
  // Jira first, so a failure here leaves nothing half-created.
  await assignToMe(key);
  const moved = await transitionTo(key, NON_EPIC.inProgressStatus);
  const jiraNote = moved ? `assigned to you and moved to ${NON_EPIC.inProgressStatus}` : `assigned to you (no "${NON_EPIC.inProgressStatus}" transition available)`;

  const root = await addRepoToPaseo(paseo, repo);
  const { workspace } = await ticketWorktree(paseo, root, key, `${key}: ${ticket.summary}`);
  const triage = entry.triage;
  const agent = await workspace.agents.create({
    config: agentConfigFromProfile(profile),
    title: `${key}${planFirst ? " (plan first)" : ""}: ${ticket.summary}`.slice(0, 60),
    prompt: planFirst ? planFirstTicketPrompt({ ticket, triage, branch: key }) : implementTicketPrompt({ ticket, triage, branch: key }),
    labels: { role: "implementer", ticket: key },
    // Plan-first agents always go through the automated reviewer, even with the global loop off.
    metadata: { [META]: { role: "implementer", stage: "implementing", rounds: 0, ticket: key, ...(planFirst ? { alwaysReview: true } : {}) } },
  });

  await updateState((s) => {
    const t = s.nonEpic.tickets[key];
    if (t) t.started = { at: new Date().toISOString(), mode: planFirst ? "plan" : "implement", agentId: agent.id, workspaceId: workspace.id, repo, jira: jiraNote };
  });
  return {
    started: true,
    message: `${key} ${jiraNote}; ${planFirst ? "plan-first agent started (it waits for your OK on the plan)" : "implementer started"} in a worktree on branch ${key}.`,
    agentId: agent.id,
  };
}

export async function setTicketHidden(keys: string[], hidden: boolean): Promise<{ ok: boolean }> {
  await updateState((s) => {
    for (const key of keys) {
      const t = s.nonEpic.tickets[key];
      if (!t) continue;
      if (hidden) t.hiddenAt = t.hiddenAt ?? new Date().toISOString();
      else delete t.hiddenAt;
    }
  });
  return { ok: true };
}

export interface TicketPr {
  url: string;
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  ci: "SUCCESS" | "FAILURE" | "PENDING" | "NONE";
  reviewDecision: string | null;
  /** GitHub mergeStateStatus: CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, HAS_HOOKS, DRAFT, UNKNOWN. */
  mergeState: string;
  /** Short human status, e.g. "Ready to merge", "Waiting for review", "CI failing". */
  label: string;
  readyToMerge: boolean;
}

const prCache = new Map<string, { at: number; pr: TicketPr | null }>();
const PR_TTL_MS = 5 * 60 * 1000;

function prLabel(pr: Omit<TicketPr, "label" | "readyToMerge">): { label: string; readyToMerge: boolean } {
  if (pr.state === "MERGED") return { label: "Merged", readyToMerge: false };
  if (pr.state === "CLOSED") return { label: "Closed without merging", readyToMerge: false };
  if (pr.isDraft) return { label: pr.ci === "FAILURE" ? "Draft · CI failing" : "Draft", readyToMerge: false };
  if (pr.mergeState === "CLEAN" || pr.mergeState === "HAS_HOOKS") return { label: "Ready to merge", readyToMerge: true };
  if (pr.mergeState === "UNSTABLE") return { label: "Mergeable (optional checks failing)", readyToMerge: true };
  if (pr.mergeState === "DIRTY") return { label: "Merge conflicts", readyToMerge: false };
  if (pr.mergeState === "BEHIND") return { label: "Behind base branch", readyToMerge: false };
  if (pr.ci === "FAILURE") return { label: "CI failing", readyToMerge: false };
  if (pr.ci === "PENDING") return { label: "CI running", readyToMerge: false };
  if (pr.reviewDecision === "CHANGES_REQUESTED") return { label: "Changes requested", readyToMerge: false };
  if (pr.reviewDecision === "REVIEW_REQUIRED") return { label: "Waiting for review", readyToMerge: false };
  return { label: "Open", readyToMerge: false };
}

/** The PR opened from the ticket's branch (always the Jira key), cached for a few minutes. */
async function ticketPr(repo: string, branch: string): Promise<TicketPr | null> {
  const key = `${repo}:${branch}`;
  const cached = prCache.get(key);
  if (cached && Date.now() - cached.at < PR_TTL_MS) return cached.pr;
  const out = await tryRun("gh", [
    "pr", "list", "-R", repo, "--head", branch, "--state", "all", "--limit", "1",
    "--json", "number,url,state,isDraft,reviewDecision,mergeStateStatus,statusCheckRollup",
  ]);
  let pr: TicketPr | null = null;
  const raw = out ? (JSON.parse(out) as Array<Record<string, unknown>>)[0] : undefined;
  if (raw) {
    const base = {
      url: raw.url as string,
      number: raw.number as number,
      state: raw.state as TicketPr["state"],
      isDraft: Boolean(raw.isDraft),
      ci: rollupCi(raw.statusCheckRollup as Parameters<typeof rollupCi>[0]),
      reviewDecision: (raw.reviewDecision as string) || null,
      mergeState: (raw.mergeStateStatus as string) ?? "UNKNOWN",
    };
    pr = { ...base, ...prLabel(base) };
  }
  prCache.set(key, { at: Date.now(), pr });
  return pr;
}

const jiraStatusCache = new Map<string, { at: number; status: string; done: boolean }>();

/** Current Jira status of a started ticket (read-only), cached like the PR status. */
async function ticketJiraStatus(key: string): Promise<{ status: string; done: boolean } | null> {
  const cached = jiraStatusCache.get(key);
  if (cached && Date.now() - cached.at < PR_TTL_MS) return cached;
  const ticket = await getTicket(key).catch(() => null);
  if (!ticket) return cached ?? null;
  const entry = { at: Date.now(), status: ticket.status, done: ticket.statusCategory === "done" };
  jiraStatusCache.set(key, entry);
  return entry;
}

export async function nonEpicView() {
  const { nonEpic } = await loadState();
  const tickets = nonEpic.order.map((k) => nonEpic.tickets[k]).filter(Boolean);
  // Started tickets that left the queue (now In Progress) stay visible until hidden.
  const startedElsewhere = Object.values(nonEpic.tickets).filter((t) => t.started && !nonEpic.order.includes(t.key));
  return {
    status: nonEpic.status,
    runAt: nonEpic.runAt ?? null,
    total: nonEpic.total ?? null,
    error: nonEpic.error ?? null,
    tickets: await Promise.all([...tickets, ...startedElsewhere].map(async (t) => ({
      key: t.key,
      url: t.url,
      rank: t.rank,
      summary: t.summary,
      type: t.type,
      priority: t.priority,
      components: t.components,
      repo: t.triage.repo ?? t.mappedRepo,
      repoSource: (t.mappedRepo ? "component" : "agent") as "component" | "agent",
      inQueue: nonEpic.order.includes(t.key),
      hidden: Boolean(t.hiddenAt),
      triage: {
        state: t.triage.state,
        effort: t.triage.effort ?? null,
        confidence: t.triage.confidence ?? null,
        summary: t.triage.summary ?? null,
        approach: t.triage.approach ?? [],
        files: t.triage.files ?? [],
        questions: t.triage.questions ?? [],
        error: t.triage.error ?? null,
        planFirst: recommendedMode(t.triage) === "plan",
        planFirstReason: t.triage.planFirstReason || null,
        agentRunnable: t.triage.effort === "non-coding" ? (t.triage.agentRunnable ?? null) : null,
        agentRunnableReason: t.triage.agentRunnableReason || null,
        updatedSinceTriage: t.triage.state === "done" && !!t.triage.basedOn && t.updated !== t.triage.basedOn,
      },
      started: t.started
        ? {
            at: t.started.at,
            mode: t.started.mode,
            agentId: t.started.agentId,
            jira: t.started.jira,
            reportPostedAt: t.started.reportPostedAt ?? null,
            reportUrl: t.started.reportUrl ?? null,
          }
        : null,
      pr: t.started?.repo ? await ticketPr(t.started.repo, t.key) : null,
      jira: t.started ? await ticketJiraStatus(t.key).then((j) => (j ? { status: j.status, done: j.done } : null)) : null,
    }))),
  };
}
