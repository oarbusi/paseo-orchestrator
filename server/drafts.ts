import type { PaseoApi } from "@getpaseo/client";
import { commentableRanges, createPendingReview, prDiff, prStatus, type DraftComment } from "./github";
import { extractJsonObject } from "./json";
import { notify } from "./notify";
import { syncReviewWorktree } from "./poller";
import { draftReviewPrompt } from "./prompts";
import { finalAssistantText } from "./review-loop";
import { loadState, updateEntry } from "./state";

/** How long the reviewer may take to answer the draft request (re-checking new commits takes time). */
const DRAFT_TIMEOUT_MS = 12 * 60 * 1000;
/** Permission prompts (plan mode, commands) are answered by the plugin's read-only policy; wait that long. */
const PERMISSION_GRACE_MS = 2 * 60 * 1000;

function log(key: string, step: string): void {
  console.log(`[drafts] ${key}: ${step}`);
}

function parseDraft(text: string): { summary: string; comments: DraftComment[] } {
  const parsed = extractJsonObject(text, "comments") as { summary?: unknown; comments?: unknown };
  const comments = Array.isArray(parsed.comments)
    ? parsed.comments
        .filter(
          (c): c is DraftComment =>
            !!c && typeof c.path === "string" && Number.isInteger(c.line) && typeof c.body === "string" && c.body.trim() !== "",
        )
        .map((c) => ({ path: c.path.replace(/^\.?\//, "").replace(/^[ab]\//, ""), line: c.line, body: c.body.trim() }))
    : [];
  return { summary: typeof parsed.summary === "string" ? parsed.summary : "", comments };
}

/**
 * Sends a prompt and waits until the reviewer's turn really ends. `run()` also returns when the agent
 * stops on a permission prompt; the plugin answers those for reviewers (read-only policy), so keep
 * waiting instead of reading a half-written answer.
 */
async function askReviewer(paseo: PaseoApi, agentId: string, prompt: string): Promise<string> {
  const ref = paseo.agents.ref(agentId);
  const deadline = Date.now() + DRAFT_TIMEOUT_MS;
  let result = await ref.run(prompt, { timeoutMs: DRAFT_TIMEOUT_MS });
  let permissionSince: number | null = null;
  while (result.status === "permission") {
    permissionSince = permissionSince ?? Date.now();
    if (Date.now() - permissionSince > PERMISSION_GRACE_MS) {
      throw new Error("The reviewer is waiting for a permission it was not granted. Open the review session to answer it, then redraft.");
    }
    await new Promise((r) => setTimeout(r, 3000));
    result = await ref.waitForFinish(Math.max(5_000, deadline - Date.now()));
    if (result.status !== "permission") permissionSince = null;
  }
  if (result.status === "timeout") throw new Error("The reviewer did not answer within 12 minutes. Try again, or open the session to see what it is doing.");
  if (result.status === "error") throw new Error(`The reviewer failed: ${result.error ?? "unknown error"}`);
  const text = await finalAssistantText(paseo, agentId, null).catch(() => "");
  return text || result.lastMessage || "";
}

async function runDraft(
  paseo: PaseoApi,
  key: string,
  agentId: string,
  url: string,
  previousSummary?: string,
  legacyDraft = false,
): Promise<void> {
  const [repo, num] = key.split("#");
  // Messaging an archived reviewer unarchives it; put it back when done.
  let wasArchived = false;
  try {
    const current = await prStatus({ url });
    if (!current) throw new Error("Could not read the PR from GitHub.");
    if (current.state !== "OPEN") throw new Error(`The PR is ${current.state.toLowerCase()}.`);
    const diff = await prDiff(url);
    const ranges = commentableRanges(diff);
    log(key, `head ${current.headSha.slice(0, 7)}, ${ranges.length} file(s) in the diff`);

    // Put the reviewer on the current code when the PR moved since it reviewed.
    const entry = (await loadState()).reviewed[key];
    const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
    wasArchived = Boolean(snapshot?.agent.archivedAt);
    const moved = entry?.headSha !== current.headSha;
    const synced = moved && snapshot?.agent.cwd ? await syncReviewWorktree(snapshot.agent.cwd, Number(num)) : false;
    if (moved) log(key, synced ? "reviewer worktree synced to the PR head" : "PR moved; reviewer told to read the current diff");

    const prompt = draftReviewPrompt({ headSha: current.headSha, reviewedSha: entry?.headSha ?? null, synced, ranges });
    let draft: { summary: string; comments: DraftComment[] };
    try {
      draft = parseDraft(await askReviewer(paseo, agentId, prompt));
    } catch (error) {
      if (!/valid JSON/i.test((error as Error).message)) throw error;
      // One retry when the answer was not usable JSON.
      log(key, "answer was not valid JSON; asking again");
      draft = parseDraft(await askReviewer(paseo, agentId, "Your last reply was not a valid JSON object. Reply again with only the JSON object in a ```json code block, exactly in the format requested."));
    }
    log(key, `reviewer returned ${draft.comments.length} comment(s)${draft.summary ? " and a summary" : ""}`);
    if (!draft.summary && draft.comments.length === 0) throw new Error("The reviewer had nothing worth posting.");

    const status = await prStatus({ url });
    if (!status) throw new Error("Could not read the PR from GitHub.");
    if (status.headSha !== current.headSha) throw new Error("The PR got new commits while drafting; redraft to use the latest code.");
    const result = await createPendingReview({
      repo,
      number: Number(num),
      headSha: status.headSha,
      summary: draft.summary,
      comments: draft.comments,
      diff,
      previousSummary,
      replaceBody: legacyDraft,
    });
    const parts = [
      `${result.inline} inline comment(s)`,
      result.snapped ? `${result.snapped} moved to the nearest changed line` : "",
      result.inBody ? `${result.inBody} in the summary (outside the diff)` : "",
      result.duplicates ? `${result.duplicates} already in your review (skipped)` : "",
    ].filter(Boolean);
    const message = `${parts.join(", ")}${result.reused ? ", added to your existing pending review" : ""}. Edit and submit on GitHub.`;
    log(key, message);
    await updateEntry(key, { draft: { state: "drafted", url: result.url, message, at: new Date().toISOString(), summary: result.body } });
    await notify("Draft review ready", `${key}: ${message}`, `draft:${key}:${Date.now()}`);
  } catch (error) {
    const message = (error as Error).message;
    console.error(`[drafts] ${key}: failed:`, message);
    await updateEntry(key, { draft: { state: "failed", message: message.slice(0, 400), at: new Date().toISOString(), summary: previousSummary } });
  } finally {
    if (wasArchived) await paseo.agents.ref(agentId).archive().catch(() => undefined);
  }
}

/** Starts drafting in the background; the PR reviews screen shows progress. */
export async function startDraft(paseo: PaseoApi, key: string): Promise<{ started: boolean; message: string }> {
  const entry = (await loadState()).reviewed[key];
  if (!entry) return { started: false, message: "Unknown review." };
  if (!entry.agentId) return { started: false, message: "No reviewer has run for this PR yet." };
  if (entry.draft?.state === "drafting") {
    // A draft stuck for longer than the timeout (e.g. after a plugin reload) can be restarted.
    const age = Date.now() - new Date(entry.draft.at).getTime();
    if (age < DRAFT_TIMEOUT_MS + PERMISSION_GRACE_MS) return { started: false, message: "Already drafting." };
  }
  const snapshot = await paseo.agents.ref(entry.agentId).refresh().catch(() => null);
  if (!snapshot) return { started: false, message: "The reviewer session no longer exists. Re-review the PR first." };
  if (snapshot.agent.status === "running") return { started: false, message: "The reviewer is busy; try again when it is idle." };
  const url = entry.url ?? `https://github.com/${key.replace("#", "/pull/")}`;
  const previousSummary = entry.draft?.summary;
  await updateEntry(key, { draft: { state: "drafting", at: new Date().toISOString(), summary: previousSummary } });
  // Drafts made before summaries were recorded were all written by the plugin.
  const legacyDraft = entry.draft?.state === "drafted" && previousSummary === undefined;
  log(key, "started");
  void runDraft(paseo, key, entry.agentId, url, previousSummary, legacyDraft);
  return { started: true, message: "Drafting the GitHub review… this can take a few minutes." };
}
