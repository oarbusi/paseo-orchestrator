import { feature, profileName } from "./settings";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentPermissionRequest, JsonValue } from "@getpaseo/protocol/agent-types";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { MAX_REVIEW_ROUNDS, META } from "./config";
import { collectWorkDiff, remoteConfigured } from "./git";
import { agentConfigFromProfile, findProfile } from "./profiles";
import {
  changesMessage,
  implementerInstructions,
  lgtmMessage,
  limitMessage,
  loopReviewPrompt,
  reviewerInstructions,
} from "./prompts";
import { isOwnPr, prStatus } from "./github";
import { setPaseo } from "./runtime";
import { trackImplementerPr } from "./babysit";
import { notify } from "./notify";

type Stage = "implementing" | "reviewing" | "approved" | "needs-human";

export interface ImplementerMeta {
  role: "implementer";
  stage?: Stage;
  rounds?: number;
  lastFingerprint?: string;
  reviewerId?: string;
  /** Reviewed before the PR even when the global review loop is off ("Plan first" tickets). */
  alwaysReview?: boolean;
  ticket?: string;
  /**
   * Set by an approval until the turn that handles it ends. That turn only commits and pushes, so its
   * edits are not reviewed again: re-reviewing them made every approval start another round.
   */
  wrapUp?: boolean;
  /** Started by hand with the Implementer profile: joins the loop only once it changes something. */
  manual?: boolean;
  /** Manual sessions: fingerprint of the work diff when the session opened ("" = no diff). */
  baseline?: string;
}

/**
 * A session started by hand may only be asking questions, often in a checkout that already differs
 * from the base branch (someone's PR). Its diff is its own work only if it moved since the session
 * opened and the branch is not another author's PR.
 */
async function hasOwnWork(cwd: string, meta: ImplementerMeta): Promise<boolean> {
  if (!meta.manual) return true;
  const diff = await collectWorkDiff(cwd);
  if (!diff || diff.fingerprint === meta.baseline) return false;
  const pr = await prStatus({ cwd });
  return !pr || pr.state !== "OPEN" || (await isOwnPr(pr.url)) === true;
}

/** Whether this implementer goes through the automated reviewer. */
function loopOn(meta: ImplementerMeta): boolean {
  return feature("reviewLoop") || meta.alwaysReview === true;
}

interface ReviewerMeta {
  role: "reviewer";
  kind: "loop" | "requested";
  implementerId?: string;
  round?: number;
  /** "owner/repo#number" for requested reviews. */
  prKey?: string;
}

type OrchestratorMeta = ImplementerMeta | ReviewerMeta;

export function readMeta(metadata: Record<string, JsonValue> | null | undefined): OrchestratorMeta | null {
  const value = metadata?.[META];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const role = (value as Record<string, unknown>).role;
  return role === "implementer" || role === "reviewer" ? (value as unknown as OrchestratorMeta) : null;
}

export function toJson(meta: OrchestratorMeta): Record<string, JsonValue> {
  return { [META]: JSON.parse(JSON.stringify(meta)) as JsonValue };
}

/** Sessions started by hand are often just questions, so the protocol's commit/push authorization is conditional. */
const MANUAL_SCOPE = `# When the protocol below applies

The user started this session by hand. The protocol below, including its authorization to commit and push, applies only once the user asks you to change something. If they ask a question or say to take no action, only answer. If the checked-out branch belongs to a PR someone else opened (bots included), never commit, push or post on it unless the user explicitly asks for that in this session.`;

/** Agents with an in-flight transition, so overlapping events don't double-trigger. */
const busy = new Set<string>();

export async function finalAssistantText(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<string> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  const entries = turnId ? page.entries.filter((e) => e.turnId === turnId) : page.entries;
  let text = "";
  for (const { item } of entries) {
    if (item.type === "user_message") text = "";
    else if (item.type === "assistant_message") text += item.text;
  }
  return text.trim();
}

async function sendToAgent(paseo: PaseoApi, agentId: string, text: string): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(text, { activeTurnBehavior: "queue" });
  } catch {
    await ref.send(text);
  }
}

/** Starts a reviewer for the implementer's current diff. Returns a human-readable status. */
export async function startLoopReview(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "cwd" | "workspaceId" | "title">,
  meta: ImplementerMeta,
  options: { force?: boolean } = {},
): Promise<string> {
  if (busy.has(agent.id)) return "A review transition is already running for this agent.";
  busy.add(agent.id);
  try {
    const rounds = meta.rounds ?? 0;
    if (!options.force && rounds >= MAX_REVIEW_ROUNDS) return "Review round limit reached.";
    const diff = await collectWorkDiff(agent.cwd);
    if (!diff) return "No changes against the base branch to review.";
    if (!options.force && diff.fingerprint === meta.lastFingerprint) return "Diff unchanged since the last review.";

    const profile = await findProfile(paseo, profileName("reviewer"));
    if (!profile) return `No agent profile named "${profileName("reviewer")}".`;

    const round = rounds + 1;
    const reviewerMeta: ReviewerMeta = { role: "reviewer", kind: "loop", implementerId: agent.id, round };
    const createOptions = {
      config: agentConfigFromProfile(profile),
      title: `Review r${round}: ${agent.title ?? agent.id.slice(0, 8)}`.slice(0, 60),
      prompt: loopReviewPrompt(diff, round, agent.title),
      labels: { role: "reviewer" },
      metadata: toJson(reviewerMeta),
    };
    const reviewer = agent.workspaceId
      ? await paseo.workspaces.ref(agent.workspaceId).agents.create(createOptions)
      : await paseo.agents.create({ ...createOptions, cwd: agent.cwd });

    await paseo.agents.ref(agent.id).setMetadata(
      toJson({ ...meta, stage: "reviewing", rounds: round, lastFingerprint: diff.fingerprint, reviewerId: reviewer.id }),
    );
    console.log(`[review-loop] round ${round} reviewer ${reviewer.id} for implementer ${agent.id}`);
    return `Started review round ${round}.`;
  } finally {
    busy.delete(agent.id);
  }
}

async function onReviewerDone(
  paseo: PaseoApi,
  reviewer: PluginHookAgent,
  meta: ReviewerMeta,
  turnId: string | null,
  completed: boolean,
): Promise<void> {
  if (meta.kind !== "loop" || !meta.implementerId) return;
  const implRef = paseo.agents.ref(meta.implementerId);
  const snapshot = await implRef.refresh();
  const implMeta = readMeta(snapshot?.agent.metadata ?? null);
  // First completion only (stage still "reviewing"): if the user later chats with this reviewer, its
  // replies must not be sent to the implementer again or re-archive the session.
  if (!implMeta || implMeta.role !== "implementer" || implMeta.reviewerId !== reviewer.id || implMeta.stage !== "reviewing") return;

  if (!completed) {
    // Reviewer failed or was canceled: let the next implementer turn trigger a fresh review.
    await implRef.setMetadata(
      toJson({ ...implMeta, stage: "implementing", rounds: Math.max(0, (implMeta.rounds ?? 1) - 1), lastFingerprint: undefined }),
    );
    return;
  }

  const raw = await finalAssistantText(paseo, reviewer.id, turnId);
  const lgtm = /VERDICT:\s*LGTM/i.test(raw);
  const review = raw.replace(/^.*VERDICT:.*$/gim, "").trim() || "(no findings)";
  const round = meta.round ?? implMeta.rounds ?? 1;

  let stage: Stage;
  let message: string;
  if (lgtm) {
    stage = "approved";
    message = lgtmMessage(round, review, snapshot ? await remoteConfigured(snapshot.agent.cwd) : true);
  } else if (round < MAX_REVIEW_ROUNDS) {
    stage = "implementing";
    message = changesMessage(round, review);
  } else {
    stage = "needs-human";
    message = limitMessage(review);
    await notify("Implementer needs you", `${snapshot?.agent.title ?? meta.implementerId}: review still requests changes after ${MAX_REVIEW_ROUNDS} rounds.`);
  }
  // An approval closes this change set: reset the round counter so later changes on the same
  // branch get a fresh review budget instead of being stuck at the round limit.
  await implRef.setMetadata(
    toJson({ ...implMeta, stage, rounds: stage === "approved" ? 0 : implMeta.rounds, wrapUp: stage === "approved" ? true : undefined }),
  );
  // Archived while the review ran: the user is done with it, and a message would wake it up.
  if (!snapshot?.agent.archivedAt) await sendToAgent(paseo, meta.implementerId, message);
  await paseo.agents.ref(reviewer.id).archive();
  console.log(`[review-loop] implementer ${meta.implementerId} → ${stage}`);
}

async function notifyRequestedReview(
  paseo: PaseoApi,
  agent: PluginHookAgent,
  meta: ReviewerMeta,
  turnId: string | null,
): Promise<void> {
  const text = await finalAssistantText(paseo, agent.id, turnId);
  const action = /SUGGESTED ACTION:\s*\**\s*(APPROVE|REQUEST_CHANGES|COMMENT)/i.exec(text)?.[1];
  if (!action) return; // A follow-up answer or a draft request, not a review.
  const label = meta.prKey ?? agent.title ?? "PR";
  await notify("PR review ready", `${label}: suggests ${action.toLowerCase().replace("_", " ")}`, `review:${agent.id}:${turnId}`);
}

/** Read-only tools of the Jira MCP that this plugin injects into agents. */
const JIRA_READ_TOOL = /(^|_)jira_(get_ticket|linked_tickets|search)($|_)/;

/** Read-only agents (reviewers, triage): refuse plan prompts and anything but read-only git/gh commands and Jira reads. */
export async function answerReadOnly(paseo: PaseoApi, agentId: string, req: AgentPermissionRequest): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  if (req.kind === "plan") {
    await ref.respondToPermission({
      requestId: req.id,
      response: { behavior: "deny", message: "Do not present a plan. Reply with your answer directly." },
    });
    return;
  }
  const command = typeof req.input?.command === "string" ? req.input.command.trim() : null;
  const toolName = (typeof req.name === "string" ? req.name : "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const readOnly =
    (command !== null &&
      !/[;&|`$><]/.test(command) &&
      /^(git (-C \S+ )?(diff|log|show|status|blame|merge-base|rev-parse|ls-files|grep)|gh pr (view|diff|checks)|gh (issue|run|release) view|gh run list|gh repo view|gh api (?!.*-X)(?!.*--method)(?!.*-f )(?!.*-F )|ls|cat|head|tail|wc|rg|grep)\b/.test(command)) ||
    // The Jira MCP is ours and only exposes GET-based tools; allow it past the shell allowlist.
    JIRA_READ_TOOL.test(toolName);
  await ref.respondToPermission({
    requestId: req.id,
    response: readOnly
      ? { behavior: "allow" }
      : { behavior: "deny", message: "This agent is read-only. Use file reads and read-only commands." },
  });
}

export function registerReviewLoop(server: PluginServerContext): Array<() => void> {
  return [
    // Tag agents launched with the Implementer profile, even from the UI.
    server.addHook("agent.create.before", async ({ request }, { paseo }) => {
      setPaseo(paseo);
      if (readMeta(request.metadata)) return;
      // Sessions started by hand with the Implementer profile join the loop only when opted in.
      if (!feature("reviewLoop") || !feature("tagManualImplementerSessions")) return;
      const profile = await findProfile(paseo, profileName("implementer"));
      if (!profile) return;
      const config = request.config;
      const matches =
        config.provider === profile.provider &&
        (!profile.model || config.model === profile.model) &&
        (!profile.modeId || config.modeId === profile.modeId);
      if (!matches) return;
      return { ...request, metadata: { ...request.metadata, ...toJson({ role: "implementer", stage: "implementing", rounds: 0, manual: true }) } };
    }),

    // Labels set via create_agent (role=implementer|reviewer) become metadata; append role instructions.
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      setPaseo(paseo);
      if (request.purpose !== "interactive") return;
      let meta = readMeta(request.metadata);
      let metadata: Record<string, JsonValue> | undefined;
      if (!meta && request.labels.role === "implementer") {
        meta = { role: "implementer", stage: "implementing", rounds: 0 };
        metadata = { ...request.metadata, ...toJson(meta) };
      }
      if (!meta) return;
      if (meta.role === "implementer" && meta.manual && meta.baseline === undefined) {
        const diff = await collectWorkDiff(request.cwd).catch(() => null);
        meta = { ...meta, baseline: diff?.fingerprint ?? "" };
        metadata = { ...request.metadata, ...toJson(meta) };
      }
      // Manual sessions in folders without a remote (e.g. the writing folders) get the review loop
      // but not the PR steps: nothing there can be pushed or opened as a PR.
      const protocol = meta.role === "implementer" ? implementerInstructions(loopOn(meta), await remoteConfigured(request.cwd)) : reviewerInstructions();
      const extra = meta.role === "implementer" && meta.manual ? `${MANUAL_SCOPE}\n\n${protocol}` : protocol;
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), extra],
        ...(metadata ? { metadata } : {}),
      };
    }),

    server.addHook("agent.turn.after", async (event, { paseo }) => {
      setPaseo(paseo);
      const meta = readMeta(event.agent.metadata);
      if (!meta || event.agent.background) return;
      try {
        if (meta.role === "reviewer") {
          if (meta.kind === "requested") {
            if (event.outcome.kind === "completed") await notifyRequestedReview(paseo, event.agent, meta, event.turnId);
            return;
          }
          await onReviewerDone(paseo, event.agent, meta, event.turnId, event.outcome.kind === "completed");
          return;
        }
        const wrappingUp = meta.stage === "approved" && meta.wrapUp === true;
        if (event.outcome.kind !== "completed") {
          // Interrupted: what follows is new work, so it must not pass as the wrap-up.
          if (wrappingUp) await paseo.agents.ref(event.agent.id).setMetadata(toJson({ ...meta, wrapUp: undefined }));
          return;
        }
        if (wrappingUp) {
          const diff = await collectWorkDiff(event.agent.cwd);
          await paseo.agents.ref(event.agent.id).setMetadata(
            toJson({ ...meta, wrapUp: undefined, lastFingerprint: diff?.fingerprint ?? meta.lastFingerprint }),
          );
          await trackImplementerPr(paseo, event.agent);
          return;
        }
        if (!(await hasOwnWork(event.agent.cwd, meta))) return;
        const stage = meta.stage ?? "implementing";
        if (stage === "approved") {
          await trackImplementerPr(paseo, event.agent);
          // Approved work can keep moving on the same branch (follow-up fixes, new commits).
          // If the diff changed since the approval it is unreviewed: re-enter the loop instead
          // of leaving the agent "approved" forever, so the new work cannot sit untracked.
          if ((meta.rounds ?? 0) < MAX_REVIEW_ROUNDS) {
            const diff = await collectWorkDiff(event.agent.cwd);
            if (diff && diff.fingerprint !== meta.lastFingerprint) {
              const nextMeta: ImplementerMeta = { ...meta, stage: "implementing", lastFingerprint: undefined };
              await paseo.agents.ref(event.agent.id).setMetadata(toJson(nextMeta));
              await startLoopReview(paseo, event.agent, nextMeta);
            }
          }
          return;
        }
        if (stage !== "implementing") return;
        if (!loopOn(meta)) {
          // No automated review: the implementer opens its own draft PR; babysit it once it exists.
          await trackImplementerPr(paseo, event.agent);
          return;
        }
        await startLoopReview(paseo, event.agent, meta);
      } catch (error) {
        console.error(`[review-loop] ${event.agent.id}:`, error);
      }
    }),

    // Reviewers are read-only: refuse plan prompts and anything but read-only git/gh commands.
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      const meta = readMeta(event.agent.metadata);
      if (meta?.role === "implementer") {
        await notify("Implementer waiting for permission", `${event.agent.title ?? event.agent.id}: ${event.request.title ?? event.request.name}`, `perm:${event.agent.id}`);
        return;
      }
      if (meta?.role !== "reviewer") return;
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}

/** RPC: reset rounds and review the agent's current diff now. */
export async function reviewNow(paseo: PaseoApi, agentId: string): Promise<{ started: boolean; message: string }> {
  setPaseo(paseo);
  const ref = paseo.agents.ref(agentId);
  const snapshot = await ref.refresh();
  if (!snapshot) return { started: false, message: "Agent not found." };
  const agent = snapshot.agent;
  const existing = readMeta(agent.metadata ?? null);
  if (existing?.role === "reviewer") return { started: false, message: "This agent is a reviewer." };
  const meta: ImplementerMeta = { role: "implementer", stage: "implementing", rounds: 0 };
  await ref.setMetadata(toJson(meta));
  const message = await startLoopReview(
    paseo,
    { id: agent.id, cwd: agent.cwd, workspaceId: agent.workspaceId ?? null, title: agent.title ?? null },
    meta,
    { force: true },
  );
  return { started: message.startsWith("Started"), message };
}
