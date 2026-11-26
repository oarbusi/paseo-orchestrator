import type { PaseoApi } from "@getpaseo/client";
import type { ReviewItem } from "../shared/contracts";
import { run } from "./exec";
import { setPaseo } from "./runtime";
import { loadState, saveState, type ReviewedEntry } from "./state";

const PR_STATE_TTL_MS = 10 * 60 * 1000;
const prCache = new Map<string, { at: number; state: ReviewItem["prState"]; title: string; author: string; url: string }>();

async function prInfo(key: string, entry: ReviewedEntry) {
  const cached = prCache.get(key);
  if (cached && Date.now() - cached.at < PR_STATE_TTL_MS) return cached;
  const [repo, number] = key.split("#");
  try {
    const view = JSON.parse(
      await run("gh", ["pr", "view", number, "-R", repo, "--json", "state,title,author,url"]),
    ) as { state: string; title: string; author: { login: string }; url: string };
    const state = (["OPEN", "MERGED", "CLOSED"].includes(view.state) ? view.state : "UNKNOWN") as ReviewItem["prState"];
    const info = { at: Date.now(), state, title: view.title, author: view.author.login, url: view.url };
    prCache.set(key, info);
    return info;
  } catch {
    return {
      at: Date.now(),
      state: "UNKNOWN" as const,
      title: entry.title ?? key,
      author: entry.author ?? "unknown",
      url: entry.url ?? `https://github.com/${repo}/pull/${number}`,
    };
  }
}

/**
 * The review is the reviewer's first turn; later turns may be the user's follow-up questions.
 * Returns the text of the earliest turn that contains a suggested action.
 */
async function reviewText(paseo: PaseoApi, agentId: string): Promise<string | null> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1000 });
  const turns = new Map<string, string>();
  for (const { item, turnId } of page.entries) {
    const key = turnId ?? "none";
    if (item.type === "user_message") turns.set(key, "");
    else if (item.type === "assistant_message") turns.set(key, (turns.get(key) ?? "") + item.text);
  }
  for (const text of turns.values()) if (ACTION_RE.test(text)) return text;
  return null;
}

const ACTION_RE = /SUGGESTED ACTION:\s*\**\s*(APPROVE|REQUEST_CHANGES|COMMENT)/i;

/** First prose of the review: the summary the prompt asks for before the findings. */
function extractSummary(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#+\s/.test(l) && !/SUGGESTED ACTION:/i.test(l));
  const clean = (l: string) =>
    l.replace(/^\d[.)]\s*/, "").replace(/^\*{0,2}summary[.:]?\*{0,2}[.:]?\s*/i, "").trim();
  // Prefer the line labeled "Summary" (or the line after a bare "Summary" label).
  const idx = lines.findIndex((l) => /^(\d[.)]\s*)?\*{0,2}summary\b/i.test(l));
  let first = idx >= 0 ? clean(lines[idx]) : "";
  if (idx >= 0 && !first && lines[idx + 1]) first = clean(lines[idx + 1]);
  if (!first) first = lines.map(clean).find((l) => l.length > 40) ?? clean(lines[0] ?? "");
  if (!first) return null;
  return first.length > 320 ? `${first.slice(0, 317)}…` : first;
}

function parseAction(text: string): ReviewedEntry["suggestedAction"] | undefined {
  const match = ACTION_RE.exec(text);
  return match ? (match[1].toUpperCase() as ReviewedEntry["suggestedAction"]) : undefined;
}

export async function listReviews(paseo: PaseoApi): Promise<{ items: ReviewItem[]; unseen: number }> {
  setPaseo(paseo);
  const state = await loadState();
  /** Field updates to persist; merged into a fresh read so concurrent poller writes survive. */
  const updates = new Map<string, Partial<ReviewedEntry>>();
  const update = (key: string, patch: Partial<ReviewedEntry>) =>
    updates.set(key, { ...updates.get(key), ...patch });

  const items = await Promise.all(
    Object.entries(state.reviewed).map(async ([key, entry]): Promise<ReviewItem> => {
      const [repo, num] = key.split("#");
      const info = await prInfo(key, entry);
      if (!entry.title || !entry.author || !entry.url) {
        Object.assign(entry, { title: info.title, author: info.author, url: info.url });
        update(key, { title: info.title, author: info.author, url: info.url });
      }

      let reviewState: ReviewItem["reviewState"] = "missing";
      let workspaceId: string | null = null;
      try {
        const snapshot = await paseo.agents.ref(entry.agentId).refresh();
        const agent = snapshot?.agent;
        if (agent) {
          workspaceId = agent.workspaceId ?? null;
          const pending = (agent.pendingPermissions ?? []).length > 0;
          if (agent.archivedAt) reviewState = "archived";
          else if (pending || agent.status === "error") reviewState = "needs-attention";
          else if (agent.status === "running" || agent.status === "initializing") reviewState = "reviewing";
          else reviewState = "done";
        }
      } catch {
        reviewState = "missing";
      }

      if (!entry.suggestedAction && (reviewState === "done" || reviewState === "archived")) {
        try {
          const text = await reviewText(paseo, entry.agentId);
          const action = text ? parseAction(text) : undefined;
          if (action) {
            entry.suggestedAction = action;
            entry.summary = extractSummary(text!) ?? undefined;
            update(key, { suggestedAction: action, summary: entry.summary });
          }
        } catch {
          // Timeline unavailable; try again next refresh.
        }
      }

      return {
        key,
        repo,
        number: Number(num),
        title: entry.title ?? info.title,
        author: entry.author ?? info.author,
        url: entry.url ?? info.url,
        at: entry.at,
        agentId: entry.agentId,
        workspaceId,
        reviewState,
        suggestedAction: entry.suggestedAction ?? null,
        summary: entry.summary ?? null,
        prState: info.state,
        // Archiving the reviewer session counts as done.
        seen: Boolean(entry.seenAt) || reviewState === "archived",
      };
    }),
  );

  if (updates.size) {
    const fresh = await loadState();
    for (const [key, patch] of updates) {
      if (fresh.reviewed[key]) Object.assign(fresh.reviewed[key], patch);
    }
    await saveState(fresh);
  }
  items.sort((a, b) => b.at.localeCompare(a.at));
  const unseen = items.filter((i) => !i.seen && i.prState === "OPEN").length;
  return { items, unseen };
}

export async function markSeen(keys: string[], seen: boolean): Promise<{ ok: boolean }> {
  const state = await loadState();
  for (const key of keys) {
    const entry = state.reviewed[key];
    if (!entry) continue;
    if (seen) entry.seenAt = entry.seenAt ?? new Date().toISOString();
    else delete entry.seenAt;
  }
  await saveState(state);
  return { ok: true };
}
