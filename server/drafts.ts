import type { PaseoApi } from "@getpaseo/client";
import { extractJsonObject } from "./json";
import { syncReviewWorktree } from "./poller";
import { commentableRanges, createPendingReview, prDiff, prStatus, type DraftComment } from "./github";
import { notify } from "./notify";
import { draftReviewPrompt } from "./prompts";
import { finalAssistantText } from "./review-loop";
import { loadState, updateEntry } from "./state";

const DRAFT_TIMEOUT_MS = 5 * 60 * 1000;

function parseDraft(text: string): { summary: string; comments: DraftComment[] } {
  const parsed = extractJsonObject(text, "comments") as { summary?: unknown; comments?: unknown };
  const comments = Array.isArray(parsed.comments)
    ? parsed.comments
        .filter(
          (c): c is DraftComment =>
            !!c && typeof c.path === "string" && Number.isInteger(c.line) && typeof c.body === "string" && c.body.trim() !== "",
        )
        .map((c) => ({ path: c.path.replace(/^\.?\//, ""), line: c.line, body: c.body.trim() }))
    : [];
  return { summary: typeof parsed.summary === "string" ? parsed.summary : "", comments };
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
  try {
    const ref = paseo.agents.ref(agentId);
    // Give the reviewer the current head and the exact commentable ranges so comments land inline.
    const current = await prStatus({ url });
    if (!current) throw new Error("Could not read the PR from GitHub.");
    const diff = await prDiff(url);
    const entry = (await loadState()).reviewed[key];
    const snapshot = await ref.refresh().catch(() => null);
    const synced = snapshot?.agent.cwd && entry?.headSha !== current.headSha ? await syncReviewWorktree(snapshot.agent.cwd, Number(num)) : false;
    await ref.run(
      draftReviewPrompt({ headSha: current.headSha, reviewedSha: entry?.headSha ?? null, synced, ranges: commentableRanges(diff) }),
      { timeoutMs: DRAFT_TIMEOUT_MS },
    );
    const draft = parseDraft(await finalAssistantText(paseo, agentId, null));
    if (!draft.summary && draft.comments.length === 0) throw new Error("Reviewer had nothing worth posting.");
    const status = await prStatus({ url });
    if (!status) throw new Error("Could not read the PR from GitHub.");
    if (status.headSha !== current.headSha) throw new Error("The PR got new commits while drafting; try again.");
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
    const message = `${result.inline} inline comment(s)${result.inBody ? `, ${result.inBody} in the summary` : ""}${result.reused ? " added to your existing pending review" : ""}. Edit and submit on GitHub.`;
    await updateEntry(key, { draft: { state: "drafted", url: result.url, message, at: new Date().toISOString(), summary: result.body } });
    await notify("Draft review ready", `${key}: ${message}`, `draft:${key}`);
  } catch (error) {
    let message = (error as Error).message;
    console.error(`[drafts] ${key}:`, error);
    await updateEntry(key, { draft: { state: "failed", message: message.slice(0, 300), at: new Date().toISOString(), summary: previousSummary } });
  }
}

/** Starts drafting in the background; the PR reviews screen shows progress. */
export async function startDraft(paseo: PaseoApi, key: string): Promise<{ started: boolean; message: string }> {
  const entry = (await loadState()).reviewed[key];
  if (!entry) return { started: false, message: "Unknown review." };
  if (entry.draft?.state === "drafting") return { started: false, message: "Already drafting." };
  const snapshot = await paseo.agents.ref(entry.agentId).refresh().catch(() => null);
  if (!snapshot) return { started: false, message: "The reviewer session no longer exists." };
  if (snapshot.agent.status === "running") return { started: false, message: "The reviewer is busy; try again when it is idle." };
  const url = entry.url ?? `https://github.com/${key.replace("#", "/pull/")}`;
  const previousSummary = entry.draft?.summary;
  await updateEntry(key, { draft: { state: "drafting", at: new Date().toISOString(), summary: previousSummary } });
  // Drafts made before summaries were recorded were all written by the plugin.
  const legacyDraft = entry.draft?.state === "drafted" && previousSummary === undefined;
  void runDraft(paseo, key, entry.agentId, url, previousSummary, legacyDraft);
  return { started: true, message: "Drafting the GitHub review…" };
}
