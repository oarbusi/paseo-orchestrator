import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runTurn } from "./agent-turn";
import { META } from "./config";
import { tryRun } from "./exec";
import type { UnaddressedItem } from "./github";
import { agentConfigFromProfile, findProfile } from "./profiles";
import { answerReadOnly } from "./review-loop";
import { setPaseo } from "./runtime";
import { PR_UNADDRESSED } from "./scripts";
import { profileName } from "./settings";

const CONSULT_TIMEOUT_MS = 15 * 60 * 1000;
const JUDGMENT = /\?|\b(why|should|shouldn'?t|instead|what about|approach|design|trade-?offs?|concern|alternative|consider|wonder|not sure|does this|is this|could we|would it)\b/i;

/**
 * Why a comment deserves the strong model, or null for mechanical ones (nits, renames, bots).
 * `woken` = triggers already delivered for this PR, to spot follow-ups in threads already answered.
 */
export function judgmentReason(item: UnaddressedItem, woken: string[]): string | null {
  if (item.fromBot) return null;
  const text = item.body || item.snippet;
  // Nits and GitHub suggestion blocks are mechanical, even with a question mark.
  if (/^\s*nit\b/i.test(text) || text.includes("```suggestion")) return null;
  if (woken.some((t) => t.startsWith(`c:${item.id}#`) && t !== `c:${item.triggerKey}`)) return "follow-up in a thread that was already answered";
  if (item.state === "CHANGES_REQUESTED") return "changes requested";
  if (item.ownerInThread || (item.fromOwner && !item.ownerOnly)) return "a discussion the user is in";
  if (JUDGMENT.test(text)) return "a question or design point";
  return null;
}

/**
 * A read-only strong-model session (the Planner profile) reads the PR and the comments that need
 * judgment, and returns guidance for the implementer: what to change and what to answer.
 */
export async function consultGuidance(
  paseo: PaseoApi,
  implementerId: string,
  url: string,
  items: Array<{ item: UnaddressedItem; reason: string }>,
): Promise<string | null> {
  const profile = await findProfile(paseo, profileName("planner"));
  if (!profile) return null;
  const impl = await paseo.agents.ref(implementerId).refresh().catch(() => null);
  const cwd = impl?.agent.cwd;
  if (!cwd) return null;
  const all = await tryRun(PR_UNADDRESSED, [url]);
  const ids = new Set(items.map((i) => i.item.id));
  let context = "";
  if (all) {
    const parsed = JSON.parse(all) as { threads: Array<{ id: string }>; conversation: Array<{ id: string }> };
    context = JSON.stringify({ threads: parsed.threads.filter((t) => ids.has(t.id)), conversation: parsed.conversation.filter((c) => ids.has(c.id)) }, null, 1).slice(0, 30_000);
  }
  const prompt = `You are a senior engineer helping an implementer agent respond to review comments on ${url}. You are read-only: never edit, commit, push or post anything. You are in the PR's worktree; read the code and \`gh pr diff ${url}\` as needed.

These comments need judgment (why each was flagged in brackets):
${items.map(({ item, reason }) => `- [${reason}] @${item.author}${item.fromOwner ? " (the PR owner, i.e. the user)" : ""} on ${item.where}: ${item.snippet}`).join("\n")}

Full threads (JSON; "fromOwner"/"ownerInThread" mark the user's own comments):
${context || "(could not load; read them with gh)"}

For each comment, reply in Markdown with:
- **What to do in the code**: precise, or "no code change" with the reason.
- **Reply to post**: the reply in the PR owner's voice, concise and specific to what was asked, following the discussion so it makes sense to everyone in the thread. No filler, no praise, no em dashes. If the user's decision is needed, say exactly what to ask them instead.
Be correct over agreeable: if a reviewer is wrong, say so politely with evidence.`;
  const agent = await (impl.agent.workspaceId
    ? paseo.workspaces.ref(impl.agent.workspaceId).agents.create({
        config: agentConfigFromProfile(profile),
        title: `Consult: ${url.split("/").slice(-3).join("/")}`.slice(0, 60),
        labels: { role: "consult" },
        metadata: { [META]: { role: "consult" } },
        background: true,
      })
    : paseo.agents.create({
        config: agentConfigFromProfile(profile),
        title: `Consult: ${url.split("/").slice(-3).join("/")}`.slice(0, 60),
        cwd,
        labels: { role: "consult" },
        metadata: { [META]: { role: "consult" } },
        background: true,
      }));
  try {
    const text = await runTurn(paseo, agent.id, prompt, { timeoutMs: CONSULT_TIMEOUT_MS, who: "The strong reviewer" });
    return text.trim() || null;
  } finally {
    await paseo.agents.ref(agent.id).archive().catch(() => undefined);
  }
}

export function registerConsultHooks(server: PluginServerContext): Array<() => void> {
  return [
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      const meta = (event.agent.metadata as Record<string, unknown> | null)?.[META] as { role?: string } | undefined;
      if (meta?.role !== "consult") return;
      setPaseo(paseo);
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}
