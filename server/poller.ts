import { homeWorkspace } from "./home-workspace";
import { feature, profileName, scratchDir, worktreesAllowed } from "./settings";
import type { PaseoApi } from "@getpaseo/client";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_DIFF_CHARS, MAX_REVIEWS_PER_POLL, META, POLL_FIRST_DELAY_MS, POLL_INTERVAL_MS, PRUNE_CLOSED_DAYS, isBotAuthor } from "./config";
import { run, tryRun } from "./exec";
import { compareDiff, myLatestReview, prDiff, prStatus, viewerLogin } from "./github";
import { addRepoToPaseo, localRepoRoot, worktreeRepoRoot } from "./projects";
import { notify } from "./notify";
import { agentConfigFromProfile, findProfile } from "./profiles";
import { rereviewPrompt, requestedReviewPrompt } from "./prompts";
import { getPaseo } from "./runtime";
import { loadState, pruneClosed, updateEntry, updateState, type ReviewedEntry } from "./state";

const PASEO_WORKTREES = join(homedir(), ".paseo", "worktrees");

interface SearchResult {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  author: { login: string; type?: string };
  repository: { nameWithOwner: string };
}


function reviewerOptions(profile: Awaited<ReturnType<typeof findProfile>>, repo: string, number: number, prompt: string) {
  return {
    config: agentConfigFromProfile(profile!),
    title: `PR review: ${repo.split("/")[1]}#${number}`.slice(0, 60),
    prompt,
    labels: { role: "pr-reviewer" },
    metadata: { [META]: { role: "reviewer", kind: "requested", prKey: `${repo}#${number}` } },
  };
}

/** Creates a worktree checkout of the PR when the repo is local; otherwise runs in the fallback dir. */
async function launchReviewer(
  paseo: PaseoApi,
  repo: string,
  number: number,
  prompt: (localCheckout: boolean) => string,
  options: { diffOnly?: boolean } = {},
): Promise<{ agentId: string; workspaceId?: string }> {
  const profile = await findProfile(paseo, profileName("reviewer"));
  if (!profile) throw new Error(`No agent profile named "${profileName("reviewer")}".`);
  const root = options.diffOnly ? null : await worktreeRepoRoot(paseo, repo);
  if (root) {
    const workspace = await paseo.workspaces.create({
      title: `Review ${repo.split("/")[1]}#${number}`,
      source: {
        kind: "worktree",
        cwd: root,
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number },
      },
    });
    const agent = await workspace.agents.create(reviewerOptions(profile, repo, number, prompt(true)));
    return { agentId: agent.id, workspaceId: workspace.id };
  }
  const home = await homeWorkspace(paseo, "orchestrator");
  const agent = await paseo.workspaces.ref(home).agents.create(reviewerOptions(profile, repo, number, prompt(false)));
  return { agentId: agent.id };
}

export interface RequestedPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
}

function toRequested(pr: SearchResult): RequestedPr {
  return { repo: pr.repository.nameWithOwner, number: pr.number, title: pr.title, url: pr.url, author: pr.author.login };
}

export async function startRequestedReview(
  paseo: PaseoApi,
  pr: RequestedPr,
  options: { diffOnly?: boolean; notes?: string } = {},
): Promise<void> {
  const repo = pr.repo;
  const view = JSON.parse(await run("gh", ["pr", "view", pr.url, "--json", "body,headRefOid"])) as {
    body: string;
    headRefOid: string;
  };
  const diff = await prDiff(pr.url);
  const truncated = diff.length > MAX_DIFF_CHARS;
  const { agentId, workspaceId } = await launchReviewer(paseo, repo, pr.number, (localCheckout) =>
    requestedReviewPrompt({
      repo,
      number: pr.number,
      title: pr.title,
      author: pr.author,
      url: pr.url,
      body: view.body ?? "",
      diff: truncated ? "" : diff,
      truncated,
      localCheckout,
      notes: options.notes,
    }),
    options,
  );
  await updateState((state) => {
    state.reviewed[`${repo}#${pr.number}`] = {
      headSha: view.headRefOid,
      agentId,
      workspaceId,
      at: new Date().toISOString(),
      title: pr.title,
      author: pr.author,
      url: pr.url,
      reviewCount: 1,
      ...(options.notes?.trim() ? { userNotes: options.notes.trim() } : {}),
    };
  });
  console.log(`[poller] started reviewer ${agentId} for ${repo}#${pr.number}`);
}

/** Fast-forwards a plugin-owned review worktree to the PR head, if it is clean. */
export async function syncReviewWorktree(cwd: string, number: number): Promise<boolean> {
  if (!cwd.startsWith(PASEO_WORKTREES)) return false;
  const dirty = await tryRun("git", ["status", "--porcelain"], cwd);
  if (dirty === null || dirty.trim()) return false;
  if ((await tryRun("git", ["fetch", "origin", `refs/pull/${number}/head`], cwd)) === null) return false;
  return (await tryRun("git", ["reset", "--hard", "FETCH_HEAD"], cwd)) !== null;
}

/** The author pushed since the last review and the user is (again) a requested reviewer. */
async function startReReview(
  paseo: PaseoApi,
  key: string,
  entry: ReviewedEntry,
  pr: SearchResult,
  newSha: string,
  options: { forceFull?: boolean } = {},
): Promise<boolean> {
  const repo = pr.repository.nameWithOwner;
  // Same head (manual re-review with no new commits) or an explicit full re-review: the full diff.
  const incremental =
    !options.forceFull && entry.headSha && entry.headSha !== newSha ? await compareDiff(repo, entry.headSha, newSha) : null;
  const diff = incremental ?? (await prDiff(pr.url));
  const truncated = diff.length > MAX_DIFF_CHARS;
  const round = (entry.reviewCount ?? 1) + 1;
  const promptFor = (localCheckout: boolean) =>
    rereviewPrompt({
      repo,
      number: pr.number,
      url: pr.url,
      oldSha: entry.headSha,
      newSha,
      incremental: incremental !== null,
      manualFull: options.forceFull,
      diff: truncated ? "" : diff,
      truncated,
      localCheckout,
      round,
      previous: entry.summary ? `${entry.suggestedAction ?? ""}: ${entry.summary}` : null,
    });

  const ref = paseo.agents.ref(entry.agentId);
  const snapshot = await ref.refresh().catch(() => null);
  const agent = snapshot?.agent;
  let agentId = entry.agentId;
  let workspaceId = entry.workspaceId;
  if (agent && (agent.status === "running" || agent.status === "initializing")) {
    return false; // Still working on the previous round; next poll picks up the new head.
  }
  if (agent && !options.forceFull && !agent.archivedAt) {
    const synced = await syncReviewWorktree(agent.cwd, pr.number);
    await ref.send(promptFor(synced));
  } else {
    // A full re-review needs a fresh session: previous turns would bias it toward a delta review.
    ({ agentId, workspaceId } = await launchReviewer(paseo, repo, pr.number, promptFor));
  }
  await updateEntry(key, (e) => {
    Object.assign(e, { headSha: newSha, agentId, workspaceId, reviewCount: round, at: new Date().toISOString() });
    delete e.suggestedAction;
    delete e.summary;
    delete e.seenAt;
    delete e.draft;
  });
  console.log(`[poller] re-review ${round} for ${key} (${incremental ? "incremental" : "full"})`);
  return true;
}

/** No reviewer is started; the PR reviews page offers "Add to Paseo & review" or "Review diff only". */
async function recordNotInPaseo(pr: SearchResult): Promise<void> {
  const repo = pr.repository.nameWithOwner;
  const key = `${repo}#${pr.number}`;
  await updateState((state) => {
    state.reviewed[key] = {
      headSha: null,
      agentId: "",
      pending: "not-in-paseo",
      at: new Date().toISOString(),
      title: pr.title,
      author: pr.author.login,
      url: pr.url,
      reviewCount: 0,
    };
  });
  await notify("Review requested (repo not in Paseo)", `${key}: ${pr.title}`, `pending:${key}`);
  console.log(`[poller] ${key} waiting: ${repo} is not a Paseo project`);
}

/** Automatic reviews are off: list the PR and wait for the user to start its review. */
async function recordNotStarted(pr: SearchResult): Promise<void> {
  const key = `${pr.repository.nameWithOwner}#${pr.number}`;
  await updateState((state) => {
    state.reviewed[key] = {
      headSha: null,
      agentId: "",
      pending: "not-started",
      at: new Date().toISOString(),
      title: pr.title,
      author: pr.author.login,
      url: pr.url,
      reviewCount: 0,
    };
  });
  await notify("Review requested", `${key}: ${pr.title}`, `not-started:${key}`);
  console.log(`[poller] ${key} listed; automatic reviews are off`);
}

/** Bot PR where the user is requested personally: wait for the user's context before reviewing. */
async function recordAwaitingInput(pr: SearchResult): Promise<void> {
  const key = `${pr.repository.nameWithOwner}#${pr.number}`;
  await updateState((state) => {
    state.reviewed[key] = {
      headSha: null,
      agentId: "",
      pending: "awaiting-input",
      at: new Date().toISOString(),
      title: pr.title,
      author: pr.author.login,
      url: pr.url,
      reviewCount: 0,
    };
  });
  await notify("Bot PR needs your input", `${key}: ${pr.title}. Add context on the PR reviews page to start the review.`, `awaiting:${key}`);
  console.log(`[poller] ${key} waiting for your input (bot PR, requested personally)`);
}

/**
 * Starts a waiting review. "add-repo"/"diff-only" resolve a repo that is not in Paseo; "start" begins
 * an awaiting-input review (diff-only when the repo can't get a worktree). `notes` go into the prompt.
 */
export async function startPendingReview(
  paseo: PaseoApi,
  key: string,
  mode: "add-repo" | "diff-only" | "start",
  notes?: string,
): Promise<{ started: boolean; message: string }> {
  const entry = (await loadState()).reviewed[key];
  if (!entry?.pending) return { started: false, message: "This review is not waiting." };
  const [repo, num] = key.split("#");
  if (mode === "add-repo") await addRepoToPaseo(paseo, repo);
  const diffOnly = mode === "diff-only" || (mode === "start" && !(await worktreeRepoRoot(paseo, repo)));
  await startRequestedReview(
    paseo,
    { repo, number: Number(num), title: entry.title ?? key, url: entry.url ?? `https://github.com/${repo}/pull/${num}`, author: entry.author ?? "unknown" },
    { diffOnly, notes },
  );
  if (mode === "add-repo") return { started: true, message: `Added ${repo} to Paseo and started the review.` };
  return { started: true, message: diffOnly ? "Started a diff-only review." : "Started the review in a worktree." };
}

/** Archive the reviewer and its plugin-created worktree once the PR is merged or closed. */
async function cleanupClosed(
  paseo: PaseoApi,
  key: string,
  entry: ReviewedEntry,
  finalPrState: "MERGED" | "CLOSED",
): Promise<void> {
  if (entry.pending) {
    await updateEntry(key, { cleanedAt: new Date().toISOString(), finalPrState });
    return;
  }
  const ref = paseo.agents.ref(entry.agentId);
  const snapshot = await ref.refresh().catch(() => null);
  const agent = snapshot?.agent;
  if (agent && !agent.archivedAt) await ref.archive().catch(() => undefined);
  const workspaceId = entry.workspaceId ?? (agent?.cwd?.startsWith(PASEO_WORKTREES) ? agent.workspaceId : undefined);
  if (workspaceId) await paseo.workspaces.archive(workspaceId).catch((e) => console.error(`[poller] archive ${key}:`, e));
  await updateEntry(key, { cleanedAt: new Date().toISOString(), finalPrState });
  console.log(`[poller] cleaned up ${key}`);
}

let polling = false;

export async function pollOnce(paseoOverride?: PaseoApi): Promise<{ started: number; message: string }> {
  if (!feature("prReviews")) return { started: 0, message: "PR reviews are turned off in the plugin settings." };
  const paseo = paseoOverride ?? getPaseo();
  if (!paseo) return { started: 0, message: "No daemon connection yet; will retry next poll." };
  if (polling) return { started: 0, message: "A poll is already running." };
  polling = true;
  try {
    const me = await viewerLogin();
    const results = JSON.parse(
      await run("gh", [
        "search", "prs",
        "--review-requested=@me",
        "--state=open",
        "--json", "number,title,url,isDraft,author,repository",
        "--limit", "100",
      ]),
    ) as SearchResult[];
    const human = results.filter(
      (pr) => !pr.isDraft && pr.author.login !== me && !isBotAuthor(pr.author.login, pr.author.type),
    );
    const state = await loadState();

    let started = 0;
    let rereviewed = 0;
    let waiting = 0;
    const auto = feature("autoReview");
    // PRs listed while automatic reviews were off are picked up once they are back on (unless hidden).
    const fresh = human.filter((pr) => {
      const entry = state.reviewed[`${pr.repository.nameWithOwner}#${pr.number}`];
      return !entry || (auto && entry.pending === "not-started" && !entry.hiddenAt);
    });
    // The cap limits how many agents start at once; listing a PR starts none.
    for (const pr of auto ? fresh.slice(0, MAX_REVIEWS_PER_POLL) : fresh) {
      try {
        const repo = pr.repository.nameWithOwner;
        if (!auto) {
          await recordNotStarted(pr);
          waiting += 1;
          continue;
        }
        if (worktreesAllowed(repo) && !(await localRepoRoot(paseo, repo))) {
          await recordNotInPaseo(pr);
          waiting += 1;
          continue;
        }
        await startRequestedReview(paseo, toRequested(pr));
        started += 1;
      } catch (error) {
        console.error(`[poller] ${pr.url}:`, error);
      }
    }

    // Bot PRs are skipped above, but one where the user is requested personally waits for their input.
    let awaiting = 0;
    try {
      const direct = JSON.parse(
        await run("gh", [
          "search", "prs", "--state=open",
          "--json", "number,title,url,isDraft,author,repository",
          "--limit", "50",
          "--", "user-review-requested:@me",
        ]),
      ) as SearchResult[];
      for (const pr of direct) {
        const key = `${pr.repository.nameWithOwner}#${pr.number}`;
        if (pr.isDraft || !isBotAuthor(pr.author.login, pr.author.type) || state.reviewed[key]) continue;
        await recordAwaitingInput(pr);
        awaiting += 1;
      }
    } catch (error) {
      console.error("[poller] direct requests:", error);
    }

    // Listed but no longer requested (a teammate took it): nothing left to review.
    if (results.length < 100) {
      const requested = new Set(results.map((pr) => `${pr.repository.nameWithOwner}#${pr.number}`));
      await updateState((fresh) => {
        for (const [key, entry] of Object.entries(fresh.reviewed)) {
          if (entry.pending === "not-started" && !entry.cleanedAt && !requested.has(key)) delete fresh.reviewed[key];
        }
      });
    }

    // Still requested and new commits since the last review → re-review (by hand when automatic reviews are off).
    for (const pr of auto ? human : []) {
      const key = `${pr.repository.nameWithOwner}#${pr.number}`;
      const entry = state.reviewed[key];
      if (!entry || entry.pending || fresh.includes(pr)) continue;
      const status = await prStatus({ url: pr.url });
      if (!status || !entry.headSha || status.headSha === entry.headSha) continue;
      try {
        if (await startReReview(paseo, key, entry, pr, status.headSha)) rereviewed += 1;
      } catch (error) {
        console.error(`[poller] re-review ${key}:`, error);
      }
    }

    // Closed PRs → cleanup; open ones → record the user's own review for calibration.
    for (const [key, entry] of Object.entries(state.reviewed)) {
      if (entry.cleanedAt) continue;
      const [repo, num] = key.split("#");
      const status = await prStatus({ url: entry.url ?? `https://github.com/${repo}/pull/${num}` });
      if (!status) continue;
      const mine = await myLatestReview(repo, Number(num), me);
      if (mine && mine !== entry.myAction) await updateEntry(key, { myAction: mine as ReviewedEntry["myAction"] });
      if (status.state === "MERGED" || status.state === "CLOSED") await cleanupClosed(paseo, key, entry, status.state);
    }

    const pruned = await pruneClosed(PRUNE_CLOSED_DAYS);
    if (pruned) console.log(`[poller] pruned ${pruned} entries closed more than ${PRUNE_CLOSED_DAYS} days ago`);

    const message = `${results.length} requested, ${human.length} from people: ${started} new, ${rereviewed} re-reviewed, ${waiting} waiting for you to start, ${awaiting} bot PR(s) awaiting your input.`;
    console.log(`[poller] ${message}`);
    return { started: started + rereviewed, message };
  } catch (error) {
    console.error("[poller] failed:", error);
    return { started: 0, message: `Poll failed: ${(error as Error).message}` };
  } finally {
    polling = false;
  }
}

export function startPoller(): () => void {
  const first = setTimeout(() => void pollOnce(), POLL_FIRST_DELAY_MS);
  const interval = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}

/** RPC: force a re-review of a tracked PR at its current head ("Re-review" on the PR card). */
export async function reReviewNow(
  paseo: PaseoApi,
  key: string,
  mode: "full" | "incremental",
): Promise<{ started: boolean; message: string }> {
  if (!feature("prReviews")) return { started: false, message: "PR reviews are turned off in the plugin settings." };
  const entry = (await loadState()).reviewed[key];
  if (!entry) return { started: false, message: "This PR is not tracked by the reviews page." };
  if (entry.pending) return { started: false, message: "This PR has not been reviewed yet; use Start review." };
  const [repo, num] = key.split("#");
  const pr: SearchResult = {
    number: Number(num),
    title: entry.title ?? key,
    url: entry.url ?? `https://github.com/${repo}/pull/${num}`,
    isDraft: false,
    author: { login: entry.author ?? "unknown" },
    repository: { nameWithOwner: repo },
  };
  const status = await prStatus({ url: pr.url });
  if (!status) return { started: false, message: "Could not fetch the PR status from GitHub." };
  const started = await startReReview(paseo, key, entry, pr, status.headSha, { forceFull: mode === "full" });
  return started
    ? { started: true, message: mode === "full" ? "Full re-review started." : "Re-review of the new commits started." }
    : { started: false, message: "The reviewer is still running; try again when it finishes." };
}
