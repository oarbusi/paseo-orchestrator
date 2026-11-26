import type { PaseoApi } from "@getpaseo/client";
import {
  FALLBACK_REVIEW_CWD,
  MAX_DIFF_CHARS,
  MAX_REVIEWS_PER_POLL,
  META,
  POLL_FIRST_DELAY_MS,
  POLL_INTERVAL_MS,
  REVIEWER_PROFILE,
  isBotAuthor,
} from "./config";
import { run } from "./exec";
import { agentConfigFromProfile, findProfile } from "./profiles";
import { requestedReviewPrompt } from "./prompts";
import { getPaseo } from "./runtime";
import { loadState, saveState } from "./state";

interface SearchResult {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  author: { login: string; type?: string };
  repository: { nameWithOwner: string };
}

async function localRepoRoot(paseo: PaseoApi, nameWithOwner: string): Promise<string | null> {
  const { projects } = await paseo.projects.list();
  const key = `remote:github.com/${nameWithOwner}`.toLowerCase();
  const match = projects.find((p) => (p.projectKey ?? "").toLowerCase() === key);
  return match?.projectRootPath ?? null;
}

async function startRequestedReview(paseo: PaseoApi, pr: SearchResult, me: string): Promise<string> {
  const repo = pr.repository.nameWithOwner;
  const view = JSON.parse(
    await run("gh", ["pr", "view", pr.url, "--json", "body,headRefOid"]),
  ) as { body: string; headRefOid: string };
  const diff = await run("gh", ["pr", "diff", pr.url]);
  const truncated = diff.length > MAX_DIFF_CHARS;

  const profile = await findProfile(paseo, REVIEWER_PROFILE);
  if (!profile) throw new Error(`No agent profile named "${REVIEWER_PROFILE}".`);

  const root = await localRepoRoot(paseo, repo);
  const prompt = requestedReviewPrompt({
    repo,
    number: pr.number,
    title: pr.title,
    author: pr.author.login,
    url: pr.url,
    body: view.body ?? "",
    diff: truncated ? "" : diff,
    truncated,
    localCheckout: root !== null,
  });
  const options = {
    config: agentConfigFromProfile(profile),
    title: `PR review: ${repo.split("/")[1]}#${pr.number}`.slice(0, 60),
    prompt,
    labels: { role: "pr-reviewer" },
    metadata: { [META]: { role: "reviewer", kind: "requested" } },
  };

  let agentId: string;
  if (root) {
    const workspace = await paseo.workspaces.create({
      title: `Review ${repo.split("/")[1]}#${pr.number}`,
      source: {
        kind: "worktree",
        cwd: root,
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number: pr.number },
      },
    });
    agentId = (await workspace.agents.create(options)).id;
  } else {
    agentId = (await paseo.agents.create({ ...options, cwd: FALLBACK_REVIEW_CWD })).id;
  }

  const state = await loadState();
  state.reviewed[`${repo}#${pr.number}`] = {
    headSha: view.headRefOid,
    agentId,
    at: new Date().toISOString(),
    title: pr.title,
    author: pr.author.login,
    url: pr.url,
  };
  await saveState(state);
  console.log(`[poller] started reviewer ${agentId} for ${repo}#${pr.number} (requested of ${me})`);
  return agentId;
}

let polling = false;

export async function pollOnce(paseoOverride?: PaseoApi): Promise<{ started: number; message: string }> {
  const paseo = paseoOverride ?? getPaseo();
  if (!paseo) return { started: 0, message: "No daemon connection yet; will retry next poll." };
  if (polling) return { started: 0, message: "A poll is already running." };
  polling = true;
  try {
    const me = (await run("gh", ["api", "user", "--jq", ".login"])).trim();
    const results = JSON.parse(
      await run("gh", [
        "search", "prs",
        "--review-requested=@me",
        "--state=open",
        "--json", "number,title,url,isDraft,author,repository",
        "--limit", "100",
      ]),
    ) as SearchResult[];
    const state = await loadState();
    const fresh = results.filter(
      (pr) =>
        !pr.isDraft &&
        pr.author.login !== me &&
        !isBotAuthor(pr.author.login, pr.author.type) &&
        !state.reviewed[`${pr.repository.nameWithOwner}#${pr.number}`],
    );
    let started = 0;
    for (const pr of fresh.slice(0, MAX_REVIEWS_PER_POLL)) {
      try {
        await startRequestedReview(paseo, pr, me);
        started += 1;
      } catch (error) {
        console.error(`[poller] ${pr.url}:`, error);
      }
    }
    const message = `${results.length} requested, ${fresh.length} new from people, started ${started}.`;
    console.log(`[poller] ${message}`);
    return { started, message };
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
