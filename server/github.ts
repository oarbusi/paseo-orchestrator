import { spawn } from "node:child_process";
import { EXEC_ENV } from "./config";
import { run, tryRun } from "./exec";
import { PR_UNADDRESSED } from "./scripts";

export type CiState = "SUCCESS" | "FAILURE" | "PENDING" | "NONE";
export type PrState = "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";

export interface PrStatus {
  url: string;
  number: number;
  repo: string;
  title: string;
  state: PrState;
  isDraft: boolean;
  headSha: string;
  /** The PR's head branch name on origin. */
  headRef: string;
  ci: CiState;
  /** True while any check is still queued or running (CI can already be FAILURE while others run). */
  ciRunning: boolean;
}

interface RollupItem {
  __typename?: string;
  status?: string;
  conclusion?: string;
  state?: string;
}

export function rollupCi(items: RollupItem[] | null | undefined): CiState {
  if (!items?.length) return "NONE";
  let pending = false;
  for (const item of items) {
    const value = (item.conclusion || item.state || "").toUpperCase();
    const status = (item.status || "").toUpperCase();
    if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(value)) {
      return "FAILURE";
    }
    if (item.__typename === "CheckRun" && status !== "COMPLETED") pending = true;
    if (["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS"].includes(value)) pending = true;
  }
  return pending ? "PENDING" : "SUCCESS";
}

export function rollupRunning(items: RollupItem[] | null | undefined): boolean {
  return (items ?? []).some((item) => {
    const value = (item.conclusion || item.state || "").toUpperCase();
    const status = (item.status || "").toUpperCase();
    return (item.__typename === "CheckRun" && status !== "COMPLETED") || ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS"].includes(value);
  });
}

const FIELDS = "url,number,title,state,isDraft,headRefOid,headRefName,statusCheckRollup,headRepository";

function toStatus(view: {
  url: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  headRefOid: string;
  headRefName?: string;
  statusCheckRollup?: RollupItem[];
}): PrStatus {
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(view.url);
  return {
    url: view.url,
    number: view.number,
    repo: match?.[1] ?? "",
    title: view.title,
    state: (["OPEN", "MERGED", "CLOSED"].includes(view.state) ? view.state : "UNKNOWN") as PrState,
    isDraft: view.isDraft,
    headSha: view.headRefOid,
    headRef: view.headRefName ?? "",
    ci: rollupCi(view.statusCheckRollup),
    ciRunning: rollupRunning(view.statusCheckRollup),
  };
}

/** PR by URL, or by the current branch when `cwd` is given instead. */
export async function prStatus(target: { url: string } | { cwd: string }): Promise<PrStatus | null> {
  const out =
    "url" in target
      ? await tryRun("gh", ["pr", "view", target.url, "--json", FIELDS])
      : await tryRun("gh", ["pr", "view", "--json", FIELDS], target.cwd);
  if (!out) return null;
  return toStatus(JSON.parse(out));
}

/** Whether the signed-in user opened this PR; null when GitHub could not be asked. */
export async function isOwnPr(url: string): Promise<boolean | null> {
  const author = (await tryRun("gh", ["pr", "view", url, "--json", "author", "--jq", ".author.login"]))?.trim();
  const me = await viewerLogin().catch(() => null);
  return author && me ? author === me : null;
}

export async function viewerLogin(): Promise<string> {
  return (await run("gh", ["api", "user", "--jq", ".login"])).trim();
}

export interface PrReviewStatus {
  reviewDecision: string | null;
  mergeState: string;
  approvedByMe: boolean;
  /** Pending review requests (people and teams), e.g. ["Docs Cloud Team"]. */
  waitingOn: string[];
  autoMerge: boolean;
}

/** Review/merge status as one gh call, plus the PR basics (for live overlays). */
export async function prReviewStatus(url: string, me: string): Promise<(PrStatus & PrReviewStatus) | null> {
  const out = await tryRun("gh", [
    "pr", "view", url, "--json",
    `${FIELDS},reviewDecision,mergeStateStatus,reviewRequests,latestReviews,autoMergeRequest`,
  ]);
  if (!out) return null;
  const raw = JSON.parse(out) as Parameters<typeof toStatus>[0] & {
    reviewDecision?: string;
    mergeStateStatus?: string;
    reviewRequests?: Array<{ login?: string; name?: string; slug?: string }>;
    latestReviews?: Array<{ author?: { login?: string }; state?: string }>;
    autoMergeRequest?: unknown;
  };
  return {
    ...toStatus(raw),
    reviewDecision: raw.reviewDecision || null,
    mergeState: raw.mergeStateStatus ?? "UNKNOWN",
    approvedByMe: (raw.latestReviews ?? []).some((r) => r.author?.login === me && r.state === "APPROVED"),
    waitingOn: (raw.reviewRequests ?? []).map((r) => r.name || r.login || r.slug || "").filter(Boolean),
    autoMerge: Boolean(raw.autoMergeRequest),
  };
}

let me: string | null = null;
/** The gh user, cached for the process. */
export async function viewerLoginCached(): Promise<string> {
  me = me ?? (await viewerLogin());
  return me;
}

/** The viewer's latest submitted review state on a PR, e.g. APPROVED, CHANGES_REQUESTED, COMMENTED. */
export async function myLatestReview(repo: string, number: number, me: string): Promise<string | null> {
  const out = await tryRun("gh", [
    "api", `repos/${repo}/pulls/${number}/reviews`, "--paginate",
    "--jq", `[.[] | select(.user.login == "${me.replace(/"/g, "")}" and .state != "PENDING" and .state != "DISMISSED")] | last | .state // empty`,
  ]);
  const state = out?.trim().split("\n").filter(Boolean).pop();
  return state || null;
}

export interface UnaddressedItem {
  id: string;
  /** Changes when a thread gets a new comment, so a follow-up reply re-triggers a wake-up. */
  triggerKey: string;
  author: string;
  where: string;
  snippet: string;
  fromBot: boolean;
  /** The comment (last in the thread) is from the PR owner, i.e. the user, not the agent. */
  fromOwner: boolean;
  /** Only the user wrote it (no one else, no @mentions): an instruction for the agent, removed once done. */
  ownerOnly: boolean;
  /** A discussion with others that the user takes part in. */
  ownerInThread: boolean;
  /** Thread id (PRRT_) or conversation comment node id (IC_/PRR_), for pr-owner-done. */
  nodeId: string;
  /** Full text of the latest comment (truncated). */
  body: string;
  /** Review state for review bodies, e.g. CHANGES_REQUESTED. */
  state: string | null;
  /** Number of comments in the thread (1 for conversation items). */
  count: number;
}

/** Threads and conversation comments still waiting for a response (see pr-unaddressed). */
export async function unaddressedItems(url: string): Promise<UnaddressedItem[] | null> {
  const out = await tryRun(PR_UNADDRESSED, [url]);
  if (!out) return null;
  const parsed = JSON.parse(out) as {
    threads: Array<{ id: string; path?: string; line?: number; fromBot?: boolean; ownerOnly?: boolean; ownerInThread?: boolean; comments: Array<{ author: string; body: string }> }>;
    conversation: Array<{ id: string; nodeId?: string; author: string; body: string; fromOwner?: boolean; ownerOnly?: boolean; state?: string | null }>;
    owner?: string;
  };
  const firstLine = (s: string) => (s.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 120);
  return [
    ...parsed.threads.map((t) => {
      const last = t.comments[t.comments.length - 1];
      return {
        id: t.id,
        triggerKey: `${t.id}#${t.comments.length}`,
        author: last?.author ?? "unknown",
        where: t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "thread",
        snippet: firstLine(last?.body ?? ""),
        fromBot: Boolean(t.fromBot),
        fromOwner: !!parsed.owner && last?.author === parsed.owner,
        ownerOnly: Boolean(t.ownerOnly),
        ownerInThread: Boolean(t.ownerInThread),
        nodeId: t.id,
        body: (last?.body ?? "").slice(0, 3000),
        state: null,
        count: t.comments.length,
      };
    }),
    ...parsed.conversation.map((c) => ({ id: c.id, triggerKey: c.id, author: c.author, where: "conversation", snippet: firstLine(c.body), fromBot: false, fromOwner: Boolean(c.fromOwner), ownerOnly: Boolean(c.ownerOnly), ownerInThread: false, nodeId: c.nodeId ?? c.id, body: c.body.slice(0, 3000), state: c.state ?? null, count: 1 })),
  ];
}

export async function unaddressedCount(url: string): Promise<number | null> {
  return (await unaddressedItems(url))?.length ?? null;
}

export async function prDiff(url: string): Promise<string> {
  return run("gh", ["pr", "diff", url]);
}

/** Diff between two commits; null when GitHub can't compare them (e.g. after a force-push). */
export async function compareDiff(repo: string, base: string, head: string): Promise<string | null> {
  return tryRun("gh", ["api", "-H", "Accept: application/vnd.github.diff", `repos/${repo}/compare/${base}...${head}`]);
}

/** Commentable lines per file as compact ranges, e.g. "32-41, 277-290". */
export function commentableRanges(diff: string): Array<{ path: string; ranges: string }> {
  return [...commentableLines(diff)].map(([path, set]) => {
    const sorted = [...set].sort((a, b) => a - b);
    const parts: string[] = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (const n of sorted.slice(1).concat([Number.NaN])) {
      if (n === prev + 1) {
        prev = n;
        continue;
      }
      if (start !== undefined) parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = n;
      prev = n;
    }
    return { path, ranges: parts.join(", ") };
  }).filter((f) => f.ranges);
}

/** Lines of the new file version that appear in the diff, which GitHub accepts for inline comments. */
export function commentableLines(diff: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let file: string | null = null;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      file = raw.startsWith("+++ b/") ? raw.slice(6) : null;
      if (file && !result.has(file)) result.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (!file || raw.startsWith("--- ") || raw.startsWith("diff --git")) continue;
    if (raw.startsWith("+") || raw.startsWith(" ")) {
      result.get(file)!.add(line);
      line += 1;
    }
  }
  return result;
}

export interface DraftComment {
  path: string;
  line: number;
  body: string;
}

/** The viewer's own PENDING review on a PR (GitHub allows at most one), or null. */
export interface PendingReview {
  id: string;
  databaseId: number;
  body: string;
  /** Commit the pending review is anchored to; new threads are placed against this commit's diff. */
  commitOid: string | null;
  comments: Array<{ path: string; line: number | null; body: string }>;
  url: string;
}

export async function viewerPendingReview(repo: string, number: number): Promise<PendingReview | null> {
  const [owner, name] = repo.split("/");
  const out = await run("gh", [
    "api", "graphql",
    "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`,
    "-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(states:PENDING,first:5){nodes{id databaseId body viewerDidAuthor commit{oid} comments(first:100){nodes{path line originalLine body}}}}}}}",
  ]);
  const nodes = (JSON.parse(out).data?.repository?.pullRequest?.reviews?.nodes ?? []) as Array<{
    id: string;
    databaseId: number;
    body: string;
    viewerDidAuthor: boolean;
    commit: { oid: string } | null;
    comments: { nodes: Array<{ path: string; line: number | null; originalLine: number | null; body: string }> };
  }>;
  const mine = nodes.find((n) => n.viewerDidAuthor);
  if (!mine) return null;
  return {
    id: mine.id,
    databaseId: mine.databaseId,
    body: mine.body,
    commitOid: mine.commit?.oid ?? null,
    comments: mine.comments.nodes.map((c) => ({ path: c.path, line: c.line ?? c.originalLine, body: c.body })),
    url: `https://github.com/${repo}/pull/${number}#pullrequestreview-${mine.databaseId}`,
  };
}

/** Comment bodies compared loosely (whitespace and the "(about line N)" prefix ignored). */
function sameComment(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/^\(about line \d+\)\s*/, "").replace(/\s+/g, " ").trim().toLowerCase();
  return norm(a) === norm(b);
}

async function graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
  const out = await runWithStdin("gh", ["api", "graphql", "--input", "-"], JSON.stringify({ query, variables }));
  const parsed = JSON.parse(out) as { errors?: Array<{ message: string }>; data?: unknown };
  if (parsed.errors?.length) throw new Error(parsed.errors.map((e) => e.message).join("; "));
  return parsed.data;
}

/**
 * Drafts review comments as a PENDING review: visible only to the viewer until they submit it.
 * If the viewer already has a pending review on the PR, the comments are added to it (GitHub allows
 * one per person), keeping anything the viewer wrote; its summary is replaced only when it is still
 * exactly the text this plugin wrote last time (`previousSummary`).
 * Comments on lines outside the diff go into the review body instead.
 */
export async function createPendingReview(input: {
  repo: string;
  number: number;
  headSha: string;
  summary: string;
  comments: DraftComment[];
  diff: string;
  previousSummary?: string;
  /** Replace the existing pending review's summary even if it differs from previousSummary. */
  replaceBody?: boolean;
}): Promise<{ url: string; inline: number; inBody: number; snapped: number; duplicates: number; reused: boolean; body: string }> {
  const lines = commentableLines(input.diff);
  // Anchor each comment on a commentable line: exact, else the nearest within SNAP lines (noted in
  // the body so nothing is misattributed); anything further away goes into the review summary.
  const SNAP = 6;
  let existing = await viewerPendingReview(input.repo, input.number);
  if (existing && existing.commitOid && existing.commitOid !== input.headSha) {
    // An empty pending review (or one holding only the summary this plugin wrote) is safe to replace.
    const onlyOurs = existing.comments.length === 0 && (existing.body.trim() === "" || existing.body.trim() === (input.previousSummary ?? "").trim());
    if (onlyOurs) {
      await run("gh", ["api", "-X", "DELETE", `repos/${input.repo}/pulls/${input.number}/reviews/${existing.databaseId}`]);
      existing = null;
    }
  }
  if (existing && existing.commitOid && existing.commitOid !== input.headSha) {
    throw new Error(
      `You have a pending review on an older commit (${existing.commitOid.slice(0, 7)}); comments for the current code can't be added to it. Submit or discard it on GitHub (${existing.url}), then redraft.`,
    );
  }
  // Redrafting: skip comments already covered by the pending review: same text, or a comment on the
  // same file within one line (a reworded version of the same finding).
  let duplicates = 0;
  const fresh = input.comments.filter((c) => {
    const dup =
      existing?.comments.some(
        (e) => e.path === c.path && (sameComment(e.body, c.body) || (e.line !== null && Math.abs(e.line - c.line) <= 1)),
      ) ?? false;
    if (dup) duplicates += 1;
    return !dup;
  });
  let snapped = 0;
  const inline: DraftComment[] = [];
  const extra: DraftComment[] = [];
  for (const c of fresh) {
    const fileLines = lines.get(c.path);
    if (fileLines?.has(c.line)) {
      inline.push(c);
      continue;
    }
    const nearest = fileLines ? [...fileLines].sort((a, b) => Math.abs(a - c.line) - Math.abs(b - c.line))[0] : undefined;
    if (nearest !== undefined && Math.abs(nearest - c.line) <= SNAP) {
      inline.push({ ...c, line: nearest, body: `(about line ${c.line}) ${c.body}` });
      snapped += 1;
    } else extra.push(c);
  }
  const body = [
    input.summary.trim(),
    ...(extra.length ? ["", ...extra.map((c) => `- \`${c.path}:${c.line}\`: ${c.body}`)] : []),
  ].join("\n");

  if (existing) {
    for (const c of inline) {
      await graphql(
        "mutation($review:ID!,$path:String!,$line:Int!,$body:String!){addPullRequestReviewThread(input:{pullRequestReviewId:$review,path:$path,line:$line,side:RIGHT,body:$body}){thread{id}}}",
        { review: existing.id, path: c.path, line: c.line, body: c.body },
      );
    }
    const keepUserBody =
      !input.replaceBody && existing.body.trim() !== "" && existing.body.trim() !== (input.previousSummary ?? "").trim();
    const newBody = keepUserBody ? (extra.length ? `${existing.body}\n\n${body}` : existing.body) : body;
    if (newBody !== existing.body) {
      await graphql("mutation($review:ID!,$body:String!){updatePullRequestReview(input:{pullRequestReviewId:$review,body:$body}){pullRequestReview{id}}}", {
        review: existing.id,
        body: newBody,
      });
    }
    return {
      url: existing.url,
      inline: inline.length,
      inBody: extra.length,
      snapped,
      duplicates,
      reused: true,
      body: newBody,
    };
  }

  const payload = JSON.stringify({
    commit_id: input.headSha,
    body,
    comments: inline.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })),
  });
  const out = await runWithStdin("gh", ["api", "-X", "POST", `repos/${input.repo}/pulls/${input.number}/reviews`, "--input", "-"], payload);
  const created = JSON.parse(out) as { html_url?: string };
  return {
    url: created.html_url ?? `https://github.com/${input.repo}/pull/${input.number}/files`,
    inline: inline.length,
    inBody: extra.length,
    snapped,
    duplicates,
    reused: false,
    body,
  };
}

export async function runWithStdin(cmd: string, args: string[], stdin: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, { env: EXEC_ENV });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolvePromise(stdout) : reject(new Error(`${cmd} ${args.join(" ")} failed: ${stderr || stdout}`)),
    );
    child.stdin.end(stdin);
  });
}
