import { profileName, worktreesAllowed } from "./settings";
import type { PaseoApi } from "@getpaseo/client";
import { MAX_CI_FIX_ATTEMPTS, META, CI_FAILURE_MAX_WAIT_MS, WAKE_DEBOUNCE_MS, WAKE_MAX_WAIT_MS } from "./config";
import { run, tryRun } from "./exec";
import { isOwnPr, prStatus, unaddressedCount, unaddressedItems, viewerLogin, type PrStatus, type UnaddressedItem } from "./github";
import { notify } from "./notify";
import { localRepoRoot } from "./projects";
import { agentConfigFromProfile, findProfile } from "./profiles";
import { adoptPrompt, batchedWakeMessage, ciLimitMessage } from "./prompts";
import { loadState, updateState, type BabysatEntry } from "./state";
import { consultGuidance, judgmentReason } from "./consult";
import { notifyNewDrafts } from "./replies";

/** True only when Paseo confirms the agent was archived (an unreachable daemon is not an answer). */
async function isArchived(paseo: PaseoApi, agentId: string): Promise<boolean> {
  const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
  return Boolean(snapshot?.agent.archivedAt);
}

async function sendQueued(paseo: PaseoApi, agentId: string, text: string): Promise<void> {
  // Archiving a session means "stop": a message would bring it back to work.
  if (await isArchived(paseo, agentId)) return;
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(text, { activeTurnBehavior: "queue" });
  } catch {
    await ref.send(text);
  }
}

/**
 * Updates the watched-PR record for an approved implementer: CI state, unaddressed comments, and the
 * CI fix counter. Sends the stop message and a notification when the counter hits the limit.
 */
export async function trackImplementerPr(
  paseo: PaseoApi,
  agent: { id: string; cwd: string; workspaceId: string | null },
  knownUrl?: string,
): Promise<BabysatEntry | null> {
  const existing = (await loadState()).babysat[agent.id];
  if (existing && existing.state !== "OPEN" && existing.closedNotified) return existing;
  const url = existing?.url ?? knownUrl;
  const status: PrStatus | null = url ? await prStatus({ url }) : await prStatus({ cwd: agent.cwd });
  if (!status) return existing ?? null;
  // Babysitting pushes commits and posts replies, so it never starts on a PR someone else opened (a
  // session may just be looking at one) or while the author is unknown.
  if (!existing && (await isOwnPr(status.url)) !== true) return null;
  const items: UnaddressedItem[] | null = status.state === "OPEN" ? await unaddressedItems(status.url) : [];
  const unaddressed = items === null ? null : items.length;

  let attempts = existing?.ciFixAttempts ?? 0;
  if (status.ci === "SUCCESS") attempts = 0;
  else if (existing && existing.ci === "FAILURE" && status.headSha !== existing.headSha) attempts += 1;

  const entry: BabysatEntry = {
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    url: status.url,
    repo: status.repo,
    number: status.number,
    title: status.title,
    state: status.state,
    isDraft: status.isDraft,
    ci: status.ci,
    headSha: status.headSha,
    unaddressed,
    ciFixAttempts: attempts,
    ciLimitNotified: status.ci === "SUCCESS" ? false : existing?.ciLimitNotified,
    closedNotified: existing?.closedNotified,
    updatedAt: new Date().toISOString(),
    woken: existing?.woken,
    pendingWake: existing?.pendingWake,
    pushCommand: existing?.pushCommand !== undefined ? existing.pushCommand : await pushCommandFor(paseo, agent, status),
    // Keep the first time this commit was seen failing; reset when the commit changes or CI recovers.
    ciFailingSince:
      status.ci !== "FAILURE"
        ? undefined
        : existing?.ciFailingSince?.sha === status.headSha
          ? existing.ciFailingSince
          : { sha: status.headSha, at: new Date().toISOString() },
  };

  const label = `${status.repo.split("/")[1]}#${status.number}`;
  if (attempts >= MAX_CI_FIX_ATTEMPTS && !entry.ciLimitNotified && status.state === "OPEN") {
    entry.ciLimitNotified = true;
    await sendQueued(paseo, agent.id, ciLimitMessage(status.url, attempts));
    await notify("CI fix limit reached", `${label}: ${attempts} fixes without green checks. Needs you.`, `ci-limit:${agent.id}`);
  }
  if ((status.state === "MERGED" || status.state === "CLOSED") && !entry.closedNotified) {
    entry.closedNotified = true;
    entry.pendingWake = undefined;
    await notify(`PR ${status.state.toLowerCase()}`, `${label}: ${status.title}`, `closed:${agent.id}`);
  }

  await scheduleOrWake(paseo, entry, status, items ?? []);

  await updateState((state) => {
    state.babysat[agent.id] = entry;
  });
  return entry;
}

/**
 * When the agent's worktree is on a differently named local branch than the PR's head branch, the
 * exact command to push to the PR; null when a plain push works. Undefined result = unknown (retry later).
 */
async function pushCommandFor(
  paseo: PaseoApi,
  agent: { id: string; cwd: string; workspaceId: string | null },
  status: PrStatus,
): Promise<string | null | undefined> {
  if (!status.headRef) return undefined;
  let dir = agent.cwd;
  if (!dir) {
    const snapshot = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    dir = snapshot?.agent.cwd ?? "";
  }
  if (!dir) return undefined;
  const local = (await tryRun("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir))?.trim();
  if (!local || local === "HEAD") return undefined;
  return local === status.headRef ? null : `git push origin HEAD:${status.headRef}`;
}

/** Things the agent should act on right now, keyed so each is delivered once. */
function actionableTriggers(entry: BabysatEntry, status: PrStatus, items: UnaddressedItem[]): string[] {
  if (status.state !== "OPEN") return [];
  const triggers: string[] = [];
  if (status.ci === "FAILURE" && !entry.ciLimitNotified) {
    // Wait for the whole run so the agent sees every failure, unless it has been failing too long.
    const since = entry.ciFailingSince ? new Date(entry.ciFailingSince.at).getTime() : Date.now();
    if (!status.ciRunning || Date.now() - since >= CI_FAILURE_MAX_WAIT_MS) triggers.push(`ci:${status.headSha}`);
  }
  for (const item of items) triggers.push(`c:${item.triggerKey}`);
  if (status.ci === "SUCCESS" && status.isDraft) triggers.push(`ready:${status.headSha}`);
  return triggers;
}

/**
 * Debounced wake-up: new triggers start (or extend) a quiet period; when it ends, the agent gets one
 * message covering everything still actionable. CI running/passing, approvals and merges never wake it.
 */
async function scheduleOrWake(paseo: PaseoApi, entry: BabysatEntry, status: PrStatus, items: UnaddressedItem[]): Promise<void> {
  const now = Date.now();
  const active = actionableTriggers(entry, status, items);
  // First time this PR is tracked: the agent just opened it (or was handed it with a plan-first
  // prompt that covers existing comments), so what exists now is the baseline, not news.
  if (entry.woken === undefined) {
    entry.woken = active;
    return;
  }
  const delivered = new Set(entry.woken ?? []);
  const fresh = active.filter((t) => !delivered.has(t) && !entry.pendingWake?.triggers.includes(t));
  if (fresh.length) {
    entry.pendingWake = {
      first: entry.pendingWake?.first ?? new Date(now).toISOString(),
      last: new Date(now).toISOString(),
      triggers: [...(entry.pendingWake?.triggers ?? []), ...fresh],
    };
  }
  const pending = entry.pendingWake;
  if (!pending) return;
  const quiet = now - new Date(pending.last).getTime() >= WAKE_DEBOUNCE_MS;
  const capped = now - new Date(pending.first).getTime() >= WAKE_MAX_WAIT_MS;
  if (!quiet && !capped) return;

  // Deliver only what is still actionable; things resolved in the meantime are dropped.
  const deliver = pending.triggers.filter((t) => active.includes(t));
  entry.pendingWake = undefined;
  if (!deliver.length) return;
  const newIds = new Set(deliver.filter((t) => t.startsWith("c:")).map((t) => t.slice(2)));
  const comments = items.filter((i) => newIds.has(i.triggerKey));
  const message = (guidance: string | null) =>
    batchedWakeMessage({
      url: status.url,
      ciFailing: deliver.some((t) => t.startsWith("ci:")) ? status.headSha : null,
      readyForReview: deliver.some((t) => t.startsWith("ready:")),
      comments,
      totalUnaddressed: items.length,
      guidance,
      pushCommand: entry.pushCommand ?? null,
    });
  // Comments that need judgment go to the strong model first; its guidance rides along in the wake-up.
  const judgment = comments.flatMap((item) => {
    const reason = judgmentReason(item, entry.woken ?? []);
    return reason ? [{ item, reason }] : [];
  });
  if (judgment.length) {
    console.log(`[babysit] consulting the strong model for ${judgment.length} comment(s) on ${status.url}`);
    const agentId = entry.agentId;
    void consultGuidance(paseo, agentId, status.url, judgment)
      .catch((error) => {
        console.error(`[babysit] consult for ${status.url} failed:`, error);
        return null;
      })
      .then((guidance) => sendQueued(paseo, agentId, message(guidance)))
      .catch((error) => console.error(`[babysit] wake ${status.url}:`, error));
  } else {
    await sendQueued(paseo, entry.agentId, message(null));
  }
  entry.woken = [...(entry.woken ?? []), ...deliver].slice(-300);
  console.log(`[babysit] woke ${entry.agentId} for ${status.url}: ${deliver.length} trigger(s)`);
}

/** Periodic refresh of every open watched PR (called by the watcher every WATCH_INTERVAL_MS). */
export async function refreshBabysat(paseo: PaseoApi): Promise<void> {
  const { babysat } = await loadState();
  for (const entry of Object.values(babysat)) {
    if (entry.state !== "OPEN") continue;
    if (await isArchived(paseo, entry.agentId)) {
      await updateState((state) => {
        delete state.babysat[entry.agentId];
      });
      console.log(`[babysit] stopped watching ${entry.url}: ${entry.agentId} is archived`);
      continue;
    }
    await trackImplementerPr(paseo, { id: entry.agentId, cwd: "", workspaceId: entry.workspaceId }).catch((error) =>
      console.error(`[babysit] ${entry.url}:`, error),
    );
  }
  await notifyNewDrafts().catch((error) => console.error("[babysit] draft notifications:", error));
}

export async function listBabysat(): Promise<BabysatEntry[]> {
  const { babysat } = await loadState();
  return Object.values(babysat).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Opt-in babysitting for a PR opened outside the review loop: a worktree on the PR branch and an
 * Implementer agent whose first turn is a plan the user confirms before anything is pushed or posted.
 */
export async function adoptPr(paseo: PaseoApi, rawUrl: string): Promise<{ started: boolean; message: string; agentId?: string }> {
  const url = rawUrl.trim().replace(/\/(files|commits|checks)\/?$/, "").replace(/[?#].*$/, "");
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(url);
  if (!match) return { started: false, message: "Paste a GitHub PR URL like https://github.com/owner/repo/pull/123." };
  const [, repo, num] = match;

  const existing = Object.values((await loadState()).babysat).find((b) => b.url === url && b.state === "OPEN");
  if (existing) {
    const alive = await paseo.agents.ref(existing.agentId).refresh().catch(() => null);
    if (alive && !alive.agent.archivedAt) return { started: false, message: "This PR is already being babysat.", agentId: existing.agentId };
  }

  const status = await prStatus({ url });
  if (!status) return { started: false, message: "Could not read the PR from GitHub." };
  if (status.state !== "OPEN") return { started: false, message: `The PR is ${status.state.toLowerCase()}.` };
  const author = JSON.parse(await run("gh", ["pr", "view", url, "--json", "author"])) as { author: { login: string } };
  if (author.author.login !== (await viewerLogin())) return { started: false, message: "Only your own PRs can be babysat." };

  if (!worktreesAllowed(repo)) return { started: false, message: `${repo} is excluded from worktrees (too large), so it can't be babysat.` };
  const root = await localRepoRoot(paseo, repo);
  if (!root) return { started: false, message: `${repo} is not a local Paseo project. Add it in Paseo first.` };
  const profile = await findProfile(paseo, profileName("implementer"));
  if (!profile) return { started: false, message: `No agent profile named "${profileName("implementer")}".` };

  const workspace = await paseo.workspaces.create({
    title: `Babysit ${repo.split("/")[1]}#${num}`,
    source: {
      kind: "worktree",
      cwd: root,
      action: "checkout",
      checkoutSource: { kind: "change_request", forge: "github", number: Number(num) },
    },
  });
  const unaddressed = await unaddressedCount(url);
  // Paseo renames the local branch (e.g. "-1") when the PR branch is checked out in another worktree.
  const local = workspace.directory ? (await tryRun("git", ["rev-parse", "--abbrev-ref", "HEAD"], workspace.directory))?.trim() : undefined;
  const pushCommand = local && status.headRef && local !== status.headRef ? `git push origin HEAD:${status.headRef}` : null;
  const agent = await workspace.agents.create({
    config: agentConfigFromProfile(profile),
    title: `Babysit: ${repo.split("/")[1]}#${num}`.slice(0, 60),
    prompt: adoptPrompt({ url, title: status.title, ci: status.ci, unaddressed, pushCommand, headRef: status.headRef }),
    labels: { role: "implementer" },
    metadata: { [META]: { role: "implementer", stage: "approved", rounds: 0, adopted: true } },
  });
  await trackImplementerPr(paseo, { id: agent.id, cwd: workspace.directory ?? root, workspaceId: workspace.id }, url);
  console.log(`[babysit] adopted ${url} with agent ${agent.id}`);
  return { started: true, message: "Babysitter started. Its first message is a plan for you to confirm.", agentId: agent.id };
}

/** The user's open PRs, marked with whether they are already babysat and whether the repo is local. */
export async function babysitCandidates(paseo: PaseoApi) {
  const prs = JSON.parse(
    await run("gh", ["search", "prs", "--author=@me", "--state=open", "--json", "number,title,url,isDraft,repository", "--limit", "50"]),
  ) as Array<{ number: number; title: string; url: string; isDraft: boolean; repository: { nameWithOwner: string } }>;
  const { babysat } = await loadState();
  const roots = new Map<string, boolean>();
  const items = [];
  for (const pr of prs) {
    const repo = pr.repository.nameWithOwner;
    if (!roots.has(repo)) roots.set(repo, (await localRepoRoot(paseo, repo)) !== null);
    const blockedReason = !worktreesAllowed(repo)
      ? "Excluded from worktrees (repo too large), so it can't be babysat."
      : !roots.get(repo)
        ? "Repo is not a local Paseo project; add it in Paseo to babysit."
        : null;
    let babysitterId: string | null = null;
    const entry = Object.values(babysat).find((b) => b.url === pr.url && b.state === "OPEN");
    if (entry) {
      const alive = await paseo.agents.ref(entry.agentId).refresh().catch(() => null);
      if (alive && !alive.agent.archivedAt) babysitterId = entry.agentId;
    }
    items.push({ url: pr.url, repo, number: pr.number, title: pr.title, isDraft: pr.isDraft, babysitterId, blockedReason });
  }
  return { items };
}
