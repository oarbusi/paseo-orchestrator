import type { PaseoApi } from "@getpaseo/client";
import { MAX_CI_FIX_ATTEMPTS } from "./config";
import { prStatus, unaddressedCount, type PrStatus } from "./github";
import { notify } from "./notify";
import { ciLimitMessage } from "./prompts";
import { loadState, updateState, type BabysatEntry } from "./state";

async function sendQueued(paseo: PaseoApi, agentId: string, text: string): Promise<void> {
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
): Promise<BabysatEntry | null> {
  const existing = (await loadState()).babysat[agent.id];
  if (existing && existing.state !== "OPEN" && existing.closedNotified) return existing;
  const status: PrStatus | null = existing
    ? await prStatus({ url: existing.url })
    : await prStatus({ cwd: agent.cwd });
  if (!status) return existing ?? null;
  const unaddressed = status.state === "OPEN" ? await unaddressedCount(status.url) : 0;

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
  };

  const label = `${status.repo.split("/")[1]}#${status.number}`;
  if (attempts >= MAX_CI_FIX_ATTEMPTS && !entry.ciLimitNotified && status.state === "OPEN") {
    entry.ciLimitNotified = true;
    await sendQueued(paseo, agent.id, ciLimitMessage(status.url, attempts));
    await notify("CI fix limit reached", `${label}: ${attempts} fixes without green checks. Needs you.`, `ci-limit:${agent.id}`);
  }
  if ((status.state === "MERGED" || status.state === "CLOSED") && !entry.closedNotified) {
    entry.closedNotified = true;
    await notify(`PR ${status.state.toLowerCase()}`, `${label}: ${status.title}`, `closed:${agent.id}`);
  }

  await updateState((state) => {
    state.babysat[agent.id] = entry;
  });
  return entry;
}

/** Periodic refresh of every open watched PR (called from the poller). */
export async function refreshBabysat(paseo: PaseoApi): Promise<void> {
  const { babysat } = await loadState();
  for (const entry of Object.values(babysat)) {
    if (entry.state !== "OPEN") continue;
    await trackImplementerPr(paseo, { id: entry.agentId, cwd: "", workspaceId: entry.workspaceId }).catch((error) =>
      console.error(`[babysit] ${entry.url}:`, error),
    );
  }
}

export async function listBabysat(): Promise<BabysatEntry[]> {
  const { babysat } = await loadState();
  return Object.values(babysat).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
