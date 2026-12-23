import type { PaseoApi } from "@getpaseo/client";
import type { RpcOutput } from "@getpaseo/plugin";
import type { ReviewItem, listReviewsRpc } from "../shared/contracts";
import { ALL_TAB_CLOSED_DAYS } from "./config";
import { run } from "./exec";
import { myLatestReview, viewerLogin } from "./github";
import { setPaseo } from "./runtime";
import { listBabysat } from "./babysit";
import { findLocalClone } from "./projects";
import { loadState, updateState, type ReviewedEntry } from "./state";

const PR_STATE_TTL_MS = 10 * 60 * 1000;
const prCache = new Map<
  string,
  { at: number; state: ReviewItem["prState"]; title: string; author: string; url: string; headSha?: string; mine?: string | null; isDraft?: boolean }
>();
let viewer: string | null = null;

async function prInfo(key: string, entry: ReviewedEntry) {
  // Finished PRs can't change: use what was saved at cleanup instead of asking GitHub.
  if (entry.cleanedAt && entry.finalPrState) {
    const [repo, number] = key.split("#");
    return {
      at: Date.now(),
      state: entry.finalPrState as ReviewItem["prState"],
      title: entry.title ?? key,
      author: entry.author ?? "unknown",
      url: entry.url ?? `https://github.com/${repo}/pull/${number}`,
      mine: entry.myAction ?? null,
    };
  }
  const cached = prCache.get(key);
  if (cached && Date.now() - cached.at < PR_STATE_TTL_MS) return cached;
  const [repo, number] = key.split("#");
  try {
    const view = JSON.parse(
      await run("gh", ["pr", "view", number, "-R", repo, "--json", "state,title,author,url,isDraft,headRefOid"]),
    ) as { state: string; title: string; author: { login: string }; url: string; isDraft: boolean; headRefOid: string };
    const state = (["OPEN", "MERGED", "CLOSED"].includes(view.state) ? view.state : "UNKNOWN") as ReviewItem["prState"];
    // The user's own review, so an approval shows on the card within the cache TTL.
    viewer = viewer ?? (await viewerLogin().catch(() => null));
    const mine = viewer ? await myLatestReview(repo, Number(number), viewer) : null;
    const info = { at: Date.now(), state, title: view.title, author: view.author.login, url: view.url, headSha: view.headRefOid, mine, isDraft: view.isDraft };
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
 * Later turns may be the user's follow-up questions or a draft request, so return the text of the
 * most recent turn that contains a suggested action (a re-review supersedes the first review).
 */
async function reviewText(paseo: PaseoApi, agentId: string): Promise<string | null> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1000 });
  const turns = new Map<string, string>();
  for (const { item, turnId } of page.entries) {
    const key = turnId ?? "none";
    if (item.type === "user_message") turns.set(key, "");
    else if (item.type === "assistant_message") turns.set(key, (turns.get(key) ?? "") + item.text);
  }
  let latest: string | null = null;
  for (const text of turns.values()) if (ACTION_RE.test(text)) latest = text;
  return latest;
}

const ACTION_RE = /SUGGESTED ACTION:\s*\**\s*(APPROVE|REQUEST_CHANGES|COMMENT)/i;
const FINDINGS_RE = /FINDINGS:\s*(\d+)\s*blocker\s*,\s*(\d+)\s*major\s*,\s*(\d+)\s*minor\s*,\s*(\d+)\s*question/i;

/** Counts from the reviewer's `FINDINGS: 0 blocker, 0 major, 0 minor, 0 question` line. */
function parseFindings(text: string): ReviewedEntry["findings"] | undefined {
  const match = FINDINGS_RE.exec(text);
  if (!match) return undefined;
  const [blocker, major, minor, question] = match.slice(1).map(Number);
  return { blocker, major, minor, question };
}

/** Strips summary labels like "Summary:", "1. Summary.", "**1. Summary.**" from a line's front. */
const SUMMARY_LABEL_RE = /^[\*#\s]*(?:\d+[.)]\s*)?(?:\*+)?summary\b[.:]*(?:\*+)?\s*/i;

/** First prose of the review: the summary the prompt asks for before the findings. */
function extractSummary(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^#+\s/.test(l) && !/SUGGESTED ACTION:/i.test(l) && !/^FINDINGS?:/i.test(l));
  const clean = (l: string) => l.replace(SUMMARY_LABEL_RE, "").trim();
  // Prefer the line labeled "Summary" (or the line after a bare "Summary" label).
  const idx = lines.findIndex((l) => /^[\*\s]*(\d+[.)]\s*)?\**\s*summary\b/i.test(l));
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

export async function listReviews(paseo: PaseoApi): Promise<RpcOutput<typeof listReviewsRpc>> {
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
      // Backfill the final state for entries cleaned up before it was saved.
      if (entry.cleanedAt && !entry.finalPrState && (info.state === "MERGED" || info.state === "CLOSED")) {
        entry.finalPrState = info.state;
        update(key, { finalPrState: info.state });
      }
      if (info.mine && info.mine !== entry.myAction && ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(info.mine)) {
        entry.myAction = info.mine as ReviewedEntry["myAction"];
        update(key, { myAction: entry.myAction });
      }

      let reviewState: ReviewItem["reviewState"] = "missing";
      let workspaceId: string | null = null;
      let localClone = false;
      if (entry.pending === "awaiting-input" || entry.pending === "not-started") {
        reviewState = entry.pending;
      } else if (entry.pending) {
        reviewState = "not-in-paseo";
        localClone = (await findLocalClone(repo)) !== null;
      } else try {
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

      // A summary starting with an unstripped "1. Summary." label means it was extracted by the
      // older, buggier extractor: re-parse it from the timeline once the label stripping is fixed.
      const staleSummary = Boolean(entry.summary && /^[\*\s]*\d*[.)]?\s*\**\s*summary\b/i.test(entry.summary));
      if ((!entry.suggestedAction || staleSummary) && (reviewState === "done" || reviewState === "archived")) {
        try {
          const text = await reviewText(paseo, entry.agentId);
          const action = text ? parseAction(text) : undefined;
          if (action) {
            entry.suggestedAction = action;
            entry.summary = extractSummary(text!) ?? undefined;
            const findings = parseFindings(text!);
            if (findings) entry.findings = findings;
            update(key, { suggestedAction: action, summary: entry.summary, findings: entry.findings });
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
        findings: entry.findings ?? null,
        prState: info.state,
        // The author may convert a PR back to draft after it was reviewed.
        isDraft: info.state === "OPEN" && Boolean(info.isDraft),
        // What is on GitHub is not what was reviewed (only meaningful while the PR is open and tracked).
        newCommits: !entry.cleanedAt && !entry.pending && Boolean(entry.headSha && info.headSha && info.headSha !== entry.headSha),
        // Archiving the reviewer session counts as done.
        seen: Boolean(entry.seenAt) || reviewState === "archived",
        reviewCount: entry.reviewCount ?? 1,
        localClone,
        hidden: Boolean(entry.hiddenAt),
        closedAt: entry.cleanedAt ?? null,
        myAction: entry.myAction ?? null,
        draft: entry.draft ? { state: entry.draft.state, url: entry.draft.url ?? null, message: entry.draft.message ?? null } : null,
      };
    }),
  );

  if (updates.size) {
    await updateState((fresh) => {
      for (const [key, patch] of updates) {
        if (fresh.reviewed[key]) Object.assign(fresh.reviewed[key], patch);
      }
    });
  }
  items.sort((a, b) => b.at.localeCompare(a.at));
  const unseen = items.filter((i) => !i.seen && i.prState === "OPEN" && !i.isDraft).length;
  const mapping: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };
  const compared = items.filter((i) => i.suggestedAction && i.myAction);
  // Monthly buckets: pruned entries live in calibration.monthly; live ones fold in by review month.
  const monthly = new Map<string, { compared: number; agreed: number }>(Object.entries(state.calibration.monthly ?? {}));
  for (const item of compared) {
    const m = monthly.get(item.at.slice(0, 7)) ?? { compared: 0, agreed: 0 };
    m.compared += 1;
    if (mapping[item.suggestedAction!] === item.myAction) m.agreed += 1;
    monthly.set(item.at.slice(0, 7), m);
  }
  const agreement = {
    compared: compared.length + state.calibration.compared,
    agreed: compared.filter((i) => mapping[i.suggestedAction!] === i.myAction).length + state.calibration.agreed,
    monthly: [...monthly.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, c]) => ({ month, compared: c.compared, agreed: c.agreed })),
  };
  const babysat = (await listBabysat()).map((b) => ({
    agentId: b.agentId,
    url: b.url,
    repo: b.repo,
    number: b.number,
    title: b.title,
    state: b.state,
    isDraft: b.isDraft,
    ci: b.ci,
    unaddressed: b.unaddressed,
    ciFixAttempts: b.ciFixAttempts,
    ciLimitReached: Boolean(b.ciLimitNotified),
    updatedAt: b.updatedAt,
  }));
  return { items, unseen, agreement, babysat, allTabClosedDays: ALL_TAB_CLOSED_DAYS };
}

export async function markSeen(keys: string[], seen: boolean): Promise<{ ok: boolean }> {
  await updateState((state) => {
    for (const key of keys) {
      const entry = state.reviewed[key];
      if (!entry) continue;
      if (seen) entry.seenAt = entry.seenAt ?? new Date().toISOString();
      else delete entry.seenAt;
    }
  });
  return { ok: true };
}

export async function setHidden(keys: string[], hidden: boolean): Promise<{ ok: boolean }> {
  await updateState((state) => {
    for (const key of keys) {
      const entry = state.reviewed[key];
      if (!entry) continue;
      if (hidden) entry.hiddenAt = entry.hiddenAt ?? new Date().toISOString();
      else delete entry.hiddenAt;
    }
  });
  return { ok: true };
}
