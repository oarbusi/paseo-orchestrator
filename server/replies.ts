import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EXEC_ENV } from "./config";
import { notify } from "./notify";
import { OWNER_COMMENTS_LOG, PR_REPLY, REPLY_DRAFTS_DIR } from "./scripts";

export interface ReplyDraft {
  id: string;
  pr: string;
  target: string;
  body: string;
  createdAt: string;
  context?: { path?: string | null; line?: number | null; author?: string | null; snippet?: string | null };
  notified?: boolean;
}

function prLabel(url: string): string {
  const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : url;
}

const SAFE_ID = /^[\w-]+$/;

async function readDrafts(): Promise<ReplyDraft[]> {
  if (!existsSync(REPLY_DRAFTS_DIR)) return [];
  const files = (await readdir(REPLY_DRAFTS_DIR)).filter((f) => f.endsWith(".json"));
  const drafts: ReplyDraft[] = [];
  for (const f of files) {
    try {
      drafts.push(JSON.parse(await readFile(join(REPLY_DRAFTS_DIR, f), "utf8")) as ReplyDraft);
    } catch {
      // half-written or corrupt; skip
    }
  }
  return drafts.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Replies the agents wrote that wait for the user, and the user's comments the agents handled. */
export async function listReplies() {
  const drafts = (await readDrafts()).map((d) => ({
    id: d.id,
    pr: d.pr,
    label: prLabel(d.pr),
    target: d.target,
    body: d.body,
    createdAt: d.createdAt,
    where: d.context?.path ? `${d.context.path}${d.context.line ? `:${d.context.line}` : ""}` : d.target.startsWith("http") ? "conversation" : "thread",
    replyingTo: d.context?.author ?? null,
    snippet: d.context?.snippet ?? null,
  }));
  let handled: Array<{ pr: string; label: string; comment: string; done: string; at: string }> = [];
  if (existsSync(OWNER_COMMENTS_LOG)) {
    handled = (await readFile(OWNER_COMMENTS_LOG, "utf8"))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const e = JSON.parse(line) as { pr: string; comment: string; done: string; at: string };
          return [{ ...e, label: prLabel(e.pr) }];
        } catch {
          return [];
        }
      })
      .reverse()
      .slice(0, 30);
  }
  return { drafts, handled };
}

/** Posts an approved (possibly edited) draft through pr-reply, which adds the agent marker. */
export async function postReplyDraft(id: string, body: string): Promise<{ ok: boolean; message: string }> {
  if (!SAFE_ID.test(id)) return { ok: false, message: "Bad draft id." };
  const file = join(REPLY_DRAFTS_DIR, `${id}.json`);
  if (!existsSync(file)) return { ok: false, message: "That draft is gone." };
  const draft = JSON.parse(await readFile(file, "utf8")) as ReplyDraft;
  if (!body.trim()) return { ok: false, message: "The reply is empty." };
  await new Promise<string>((resolve, reject) =>
    execFile(PR_REPLY, [draft.pr, draft.target, body.trim()], { env: { ...EXEC_ENV, PASEO_FORCE_POST: "1" }, timeout: 60_000 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr || error.message)) : resolve(stdout),
    ),
  );
  await unlink(file).catch(() => undefined);
  return { ok: true, message: `Posted on ${prLabel(draft.pr)}.` };
}

export async function discardReplyDraft(id: string): Promise<{ ok: boolean; message: string }> {
  if (!SAFE_ID.test(id)) return { ok: false, message: "Bad draft id." };
  await unlink(join(REPLY_DRAFTS_DIR, `${id}.json`)).catch(() => undefined);
  return { ok: true, message: "Discarded." };
}

/** One notification per new draft (called by the babysitting watcher). */
export async function notifyNewDrafts(): Promise<void> {
  for (const d of await readDrafts()) {
    if (d.notified) continue;
    await notify("Reply waiting for you", `${prLabel(d.pr)}: ${d.body.replace(/\s+/g, " ").slice(0, 120)}`, `draft-reply:${d.id}`);
    await writeFile(join(REPLY_DRAFTS_DIR, `${d.id}.json`), JSON.stringify({ ...d, notified: true }, null, 2)).catch(() => undefined);
  }
}
