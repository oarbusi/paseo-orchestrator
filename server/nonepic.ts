import type { PaseoApi } from "@getpaseo/client";
import { existsSync } from "node:fs";
import {
  COMPONENT_REPOS,
  FALLBACK_REVIEW_CWD,
  IMPLEMENTER_PROFILE,
  META,
  NON_EPIC,
  PLANNER_PROFILE,
  REPOS_DIR,
  RESEARCHER_PROFILE,
  worktreesAllowed,
} from "./config";
import { tryRun } from "./exec";
import { assignToMe, getTicket, topColumnTickets, transitionTo, type JiraTicket } from "./jira";
import { notify } from "./notify";
import { agentConfigFromProfile, findProfile, providerString } from "./profiles";
import { addRepoToPaseo, findLocalClone, localRepoRoot } from "./projects";
import { implementTicketPrompt, planTicketPrompt, triagePrompt } from "./prompts";
import { loadState, updateState, type Effort, type TicketEntry, type TicketTriage } from "./state";

function mappedRepo(components: string[]): string | null {
  const repos = [...new Set(components.map((c) => COMPONENT_REPOS[c]).filter(Boolean))];
  return repos.length === 1 ? repos[0] : null;
}

async function defaultBranch(root: string): Promise<string> {
  const head = (await tryRun("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], root))?.trim();
  return head ? head.replace(/^origin\//, "") : "master";
}

/**
 * Where a triage agent reads code: a plugin-owned worktree reset to the default branch when the repo
 * is a Paseo project, else an existing clone (read-only), else the fallback dir.
 */
async function triageLocation(
  paseo: PaseoApi,
  repo: string | null,
): Promise<{ workspaceId?: string; cwd: string; note: string }> {
  const fallbackNote = `Local clones live under ${REPOS_DIR}; read them directly, or use read-only gh commands.`;
  if (!repo) return { cwd: FALLBACK_REVIEW_CWD, note: fallbackNote };
  const root = worktreesAllowed(repo) ? await localRepoRoot(paseo, repo) : null;
  if (root) {
    const branch = await defaultBranch(root);
    const existingId = (await loadState()).nonEpic.triageWorkspaces[repo];
    let workspaceId = existingId;
    let cwd: string | null = null;
    if (existingId) {
      const snapshot = await paseo.workspaces.ref(existingId).refresh().catch(() => null);
      // An archived worktree is removed from disk, so existence of the directory is the liveness check.
      if (snapshot?.workspaceDirectory && existsSync(snapshot.workspaceDirectory)) cwd = snapshot.workspaceDirectory;
    }
    if (!cwd) {
      const workspace = await paseo.workspaces.create({
        title: `Non-epic triage: ${repo.split("/")[1]}`,
        source: { kind: "worktree", cwd: root, action: "branch-off", baseBranch: branch, branchName: "paseo-non-epic-triage" },
      });
      workspaceId = workspace.id;
      cwd = workspace.directory ?? root;
      await updateState((s) => {
        s.nonEpic.triageWorkspaces[repo] = workspace.id;
      });
    }
    // Plugin-owned and read-only: always triage against the latest default branch.
    await tryRun("git", ["fetch", "origin", branch], cwd);
    await tryRun("git", ["reset", "--hard", `origin/${branch}`], cwd);
    return { workspaceId, cwd, note: `Your working directory is a clean checkout of ${repo} at origin/${branch}.` };
  }
  const clone = await findLocalClone(repo);
  if (clone) {
    return { cwd: FALLBACK_REVIEW_CWD, note: `A clone of ${repo} is at ${clone} (it may not be on the default branch; prefer \`git -C ${clone} show origin/HEAD:<path>\`).` };
  }
  return { cwd: FALLBACK_REVIEW_CWD, note: `There is no local clone of ${repo}; use read-only gh commands to browse it. ${fallbackNote}` };
}

async function launchTriage(paseo: PaseoApi, ticket: JiraTicket, rank: number): Promise<string> {
  const profile = await findProfile(paseo, RESEARCHER_PROFILE);
  if (!profile) throw new Error(`No agent profile named "${RESEARCHER_PROFILE}".`);
  const repo = mappedRepo(ticket.components);
  const location = await triageLocation(paseo, repo);
  const options = {
    config: agentConfigFromProfile(profile),
    title: `Triage ${ticket.key}`.slice(0, 60),
    prompt: triagePrompt({ ticket, rank, repo, repoSource: repo ? "component" : "agent", cwdNote: location.note }),
    labels: { role: "triage" },
    metadata: { [META]: { role: "triage", ticket: ticket.key } },
    background: true,
  };
  const agent = location.workspaceId
    ? await paseo.workspaces.ref(location.workspaceId).agents.create(options)
    : await paseo.agents.create({ ...options, cwd: location.cwd });
  return agent.id;
}

async function setTriage(key: string, patch: Partial<TicketTriage>): Promise<void> {
  await updateState((s) => {
    const entry = s.nonEpic.tickets[key];
    if (entry) entry.triage = { ...entry.triage, ...patch };
  });
}

async function finishIfDone(): Promise<void> {
  const done = await updateState((s) => {
    const ne = s.nonEpic;
    if (ne.status !== "triaging") return null;
    const current = ne.order.map((k) => ne.tickets[k]).filter(Boolean);
    if (current.some((t) => t.triage.state === "running" || t.triage.state === "pending")) return null;
    ne.status = "idle";
    return current;
  });
  if (!done) return;
  const quick = done.filter((t) => t.triage.effort === "quick").length;
  await notify("Non-epic triage ready", `${done.length} tickets triaged, ${quick} quick win${quick === 1 ? "" : "s"}.`, `nonepic:${Date.now()}`);
}

/** Pulls the top tickets and triages new or changed ones in parallel. */
export async function runTriage(paseo: PaseoApi): Promise<{ started: boolean; message: string }> {
  const proceed = await updateState((s) => {
    if (s.nonEpic.status !== "idle") return false;
    s.nonEpic.status = "fetching";
    s.nonEpic.error = undefined;
    return true;
  });
  if (!proceed) return { started: false, message: "A triage run is already in progress." };

  let tickets: JiraTicket[];
  let total: number;
  try {
    ({ tickets, total } = await topColumnTickets(NON_EPIC));
  } catch (error) {
    await updateState((s) => {
      s.nonEpic.status = "idle";
      s.nonEpic.error = (error as Error).message;
    });
    return { started: false, message: (error as Error).message };
  }

  const toTriage: Array<{ ticket: JiraTicket; rank: number }> = [];
  await updateState((s) => {
    const ne = s.nonEpic;
    ne.order = tickets.map((t) => t.key);
    ne.total = total;
    ne.runAt = new Date().toISOString();
    tickets.forEach((t, i) => {
      const previous = ne.tickets[t.key];
      const keep = previous?.triage.state === "done" && previous.triage.basedOn === t.updated;
      ne.tickets[t.key] = {
        key: t.key,
        url: t.url,
        rank: i + 1,
        summary: t.summary,
        type: t.type,
        priority: t.priority,
        status: t.status,
        components: t.components,
        updated: t.updated,
        mappedRepo: mappedRepo(t.components),
        triage: keep ? previous.triage : { state: "pending", basedOn: t.updated },
        started: previous?.started,
        hiddenAt: previous?.hiddenAt,
      };
      if (!keep && !previous?.started) toTriage.push({ ticket: t, rank: i + 1 });
    });
    // Drop tickets that left the queue and were never started.
    for (const key of Object.keys(ne.tickets)) {
      if (!ne.order.includes(key) && !ne.tickets[key].started) delete ne.tickets[key];
    }
    ne.status = toTriage.length ? "triaging" : "idle";
  });

  await Promise.all(
    toTriage.map(async ({ ticket, rank }) => {
      try {
        const agentId = await launchTriage(paseo, ticket, rank);
        await setTriage(ticket.key, { state: "running", agentId });
      } catch (error) {
        await setTriage(ticket.key, { state: "failed", error: (error as Error).message });
      }
    }),
  );
  await finishIfDone();
  const kept = tickets.length - toTriage.length;
  return {
    started: true,
    message: `Pulled ${tickets.length} of ${total} tickets; triaging ${toTriage.length}${kept ? `, ${kept} unchanged since last run` : ""}.`,
  };
}

export async function retriage(paseo: PaseoApi, key: string): Promise<{ started: boolean; message: string }> {
  const entry = (await loadState()).nonEpic.tickets[key];
  if (!entry) return { started: false, message: "Unknown ticket." };
  const ticket = await getTicket(key);
  const agentId = await launchTriage(paseo, ticket, entry.rank);
  await updateState((s) => {
    const t = s.nonEpic.tickets[key];
    if (t) t.triage = { state: "running", agentId, basedOn: ticket.updated };
    if (s.nonEpic.status === "idle") s.nonEpic.status = "triaging";
  });
  return { started: true, message: `Re-triaging ${key}.` };
}

const EFFORTS: Effort[] = ["quick", "medium", "needs-detail", "non-coding"];

export function parseTriage(text: string): Partial<TicketTriage> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Triage agent did not return JSON.");
  const raw = JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const effort = EFFORTS.includes(raw.effort as Effort) ? (raw.effort as Effort) : "needs-detail";
  const confidence = ["low", "medium", "high"].includes(raw.confidence as string) ? (raw.confidence as TicketTriage["confidence"]) : "low";
  const repo = typeof raw.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(raw.repo) ? raw.repo : null;
  return {
    effort,
    confidence,
    repo,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    approach: list(raw.approach),
    files: list(raw.files),
    questions: list(raw.questions),
  };
}

/** Called from the turn hook when a triage agent finishes. */
export async function onTriageDone(paseo: PaseoApi, agentId: string, key: string, text: string | null, ok: boolean): Promise<void> {
  const entry = (await loadState()).nonEpic.tickets[key];
  if (!entry || entry.triage.agentId !== agentId) return;
  if (!ok || !text) {
    await setTriage(key, { state: "failed", error: "Triage agent did not finish." });
  } else {
    try {
      await setTriage(key, { ...parseTriage(text), state: "done", error: undefined });
    } catch (error) {
      await setTriage(key, { state: "failed", error: (error as Error).message });
    }
  }
  await paseo.agents.ref(agentId).archive().catch(() => undefined);
  await finishIfDone();
}

/** Assigns the ticket, moves it to In Progress, and starts an implementer (or a planner for "needs detail"). */
export async function startTicket(paseo: PaseoApi, key: string): Promise<{ started: boolean; message: string; agentId?: string }> {
  const entry: TicketEntry | undefined = (await loadState()).nonEpic.tickets[key];
  if (!entry) return { started: false, message: "Unknown ticket." };
  if (entry.started) return { started: false, message: "Already started.", agentId: entry.started.agentId };
  if (entry.triage.state !== "done") return { started: false, message: "Triage has not finished for this ticket." };
  if (entry.triage.effort === "non-coding") return { started: false, message: "Triage marked this as non-coding work." };
  const repo = entry.triage.repo ?? entry.mappedRepo;
  if (!repo) return { started: false, message: "Triage could not tell which repo this belongs to. Re-triage or start it manually." };
  if (!worktreesAllowed(repo)) return { started: false, message: `${repo} is excluded from worktrees.` };

  const planFirst = entry.triage.effort === "needs-detail";
  const [implementer, planner] = await Promise.all([findProfile(paseo, IMPLEMENTER_PROFILE), findProfile(paseo, PLANNER_PROFILE)]);
  if (!implementer) return { started: false, message: `No agent profile named "${IMPLEMENTER_PROFILE}".` };
  if (planFirst && !planner) return { started: false, message: `No agent profile named "${PLANNER_PROFILE}".` };

  const ticket = await getTicket(key);
  // Jira first, so a failure here leaves nothing half-created.
  await assignToMe(key);
  const moved = await transitionTo(key, NON_EPIC.inProgressStatus);
  const jiraNote = moved ? `assigned to you and moved to ${NON_EPIC.inProgressStatus}` : `assigned to you (no "${NON_EPIC.inProgressStatus}" transition available)`;

  const root = await addRepoToPaseo(paseo, repo);
  const base = await defaultBranch(root);
  const workspace = await paseo.workspaces.create({
    title: `${key}: ${ticket.summary}`.slice(0, 80),
    source: { kind: "worktree", cwd: root, action: "branch-off", baseBranch: base, branchName: key },
  });
  const triage = entry.triage;
  const agent = planFirst
    ? await workspace.agents.create({
        config: agentConfigFromProfile(planner!),
        title: `Plan ${key}`.slice(0, 60),
        prompt: planTicketPrompt({
          ticket,
          triage,
          branch: key,
          implementerProvider: providerString(implementer),
          implementerMode: implementer.modeId,
        }),
        labels: { role: "planner", ticket: key },
      })
    : await workspace.agents.create({
        config: agentConfigFromProfile(implementer),
        title: `${key}: ${ticket.summary}`.slice(0, 60),
        prompt: implementTicketPrompt({ ticket, triage, branch: key }),
        labels: { role: "implementer", ticket: key },
        metadata: { [META]: { role: "implementer", stage: "implementing", rounds: 0, ticket: key } },
      });

  await updateState((s) => {
    const t = s.nonEpic.tickets[key];
    if (t) t.started = { at: new Date().toISOString(), mode: planFirst ? "plan" : "implement", agentId: agent.id, workspaceId: workspace.id, repo, jira: jiraNote };
  });
  return {
    started: true,
    message: `${key} ${jiraNote}; ${planFirst ? "planner" : "implementer"} started in a worktree on branch ${key}.`,
    agentId: agent.id,
  };
}

export async function setTicketHidden(keys: string[], hidden: boolean): Promise<{ ok: boolean }> {
  await updateState((s) => {
    for (const key of keys) {
      const t = s.nonEpic.tickets[key];
      if (!t) continue;
      if (hidden) t.hiddenAt = t.hiddenAt ?? new Date().toISOString();
      else delete t.hiddenAt;
    }
  });
  return { ok: true };
}

export async function nonEpicView() {
  const { nonEpic } = await loadState();
  const tickets = nonEpic.order.map((k) => nonEpic.tickets[k]).filter(Boolean);
  // Started tickets that left the queue (now In Progress) stay visible until hidden.
  const startedElsewhere = Object.values(nonEpic.tickets).filter((t) => t.started && !nonEpic.order.includes(t.key));
  return {
    status: nonEpic.status,
    runAt: nonEpic.runAt ?? null,
    total: nonEpic.total ?? null,
    error: nonEpic.error ?? null,
    tickets: [...tickets, ...startedElsewhere].map((t) => ({
      key: t.key,
      url: t.url,
      rank: t.rank,
      summary: t.summary,
      type: t.type,
      priority: t.priority,
      components: t.components,
      repo: t.triage.repo ?? t.mappedRepo,
      repoSource: (t.mappedRepo ? "component" : "agent") as "component" | "agent",
      inQueue: nonEpic.order.includes(t.key),
      hidden: Boolean(t.hiddenAt),
      triage: {
        state: t.triage.state,
        effort: t.triage.effort ?? null,
        confidence: t.triage.confidence ?? null,
        summary: t.triage.summary ?? null,
        approach: t.triage.approach ?? [],
        files: t.triage.files ?? [],
        questions: t.triage.questions ?? [],
        error: t.triage.error ?? null,
      },
      started: t.started ? { at: t.started.at, mode: t.started.mode, agentId: t.started.agentId, jira: t.started.jira } : null,
    })),
  };
}
