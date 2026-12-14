import { createHash } from "node:crypto";
import { feature, profileName, worktreesAllowed } from "../settings";
import type { PaseoApi } from "@getpaseo/client";
import { META, JIRA_BASE, ONCALL } from "../config";
import { runTurnJson } from "../agent-turn";
import { guidePrompt } from "../docs/files";
import { runValeText, type ValeAlert } from "../docs/vale";
import { homeWorkspace } from "../home-workspace";
import { run, tryRun } from "../exec";
import { prReviewStatus, prStatus, runWithStdin, viewerLoginCached } from "../github";
import {
  addComment,
  addLabel,
  boardTickets,
  columnStatusIds,
  createTicket,
  getTicket,
  myself,
  quickFilterJql,
  remoteLinks,
  type JiraTicket,
} from "../jira";
import { ticketWorktree } from "../nonepic";
import { notify } from "../notify";
import { agentConfigFromProfile, findProfile } from "../profiles";
import { addRepoToPaseo } from "../projects";
import { loadState, updateState, type OncallJob, type OncallJobKind, type OncallReview, type OncallReviewFinding, type OncallTriage, type PrVerdict, type SecurityVerdict } from "../state";
import { extractJsonObject } from "../json";
import { fetchDashboard, teamFile, type Dashboard, type DashboardSection } from "./dashboard";
import {
  botPrPrompt,
  helpFixPrompt,
  helpReviewPrompt,
  helpTriagePrompt,
  issueTriagePrompt,
  securityPrompt,
  testInvestigationPrompt,
  weeklySummaryPrompt,
} from "./prompts";
import { endOfWorkday, isActive, mondayOf, oncallStatus, startOfWorkday } from "./schedule";

const AI_REVIEW_TIMEOUT_MS = 12 * 60 * 1000;
const AI_FIX_TIMEOUT_MS = 10 * 60 * 1000;

// ---------- activity ----------

async function logActivity(text: string): Promise<void> {
  await updateState((s) => {
    s.oncall.activity = [...s.oncall.activity, { at: new Date().toISOString(), text }].slice(-300);
  });
}

// ---------- jobs ----------

async function launchJob(
  paseo: PaseoApi,
  job: { id: string; kind: OncallJobKind; target: string; title: string; prompt: string; basedOn?: string },
): Promise<void> {
  const profile = await findProfile(paseo, profileName("researcher"));
  if (!profile) throw new Error(`No agent profile named "${profileName("researcher")}".`);
  // All on-call agents live in one pinned "On-call" workspace (background, left open when they
  // finish so "Open agent" on the page can focus them; stale ones are pruned on sync).
  const workspaceId = await homeWorkspace(paseo, "oncall");
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: agentConfigFromProfile(profile),
    title: job.title.slice(0, 60),
    prompt: job.prompt,
    labels: { role: "oncall" },
    metadata: { [META]: { role: "oncall-job", job: job.id } },
    background: true,
  });
  await updateState((s) => {
    const previous = s.oncall.jobs[job.id];
    s.oncall.jobs[job.id] = {
      id: job.id,
      kind: job.kind,
      target: job.target,
      title: job.title,
      state: "running",
      agentId: agent.id,
      basedOn: job.basedOn,
      startedAt: new Date().toISOString(),
      // Keep what the user already did with the previous version.
      posted: previous?.posted,
      fix: previous?.fix,
      merged: previous?.merged,
    };
  });
}

function parseTriage(text: string): OncallTriage {
  const raw = extractJsonObject(text, "summary");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const reply = raw.reply as Record<string, unknown> | null | undefined;
  return {
    summary: str(raw.summary),
    waitingOn: ["team", "reporter"].includes(raw.waitingOn as string) ? (raw.waitingOn as "team" | "reporter") : "unclear",
    confidence: ["low", "medium", "high"].includes(raw.confidence as string) ? (raw.confidence as OncallTriage["confidence"]) : "low",
    product: str(raw.product) || "Other",
    requiredInfo: Array.isArray(raw.requiredInfo)
      ? raw.requiredInfo
          .filter((r): r is { item: string; status: string } => !!r && typeof r.item === "string")
          .map((r) => ({ item: r.item, status: (["provided", "partial", "missing"].includes(r.status) ? r.status : "missing") as "provided" | "partial" | "missing" }))
      : [],
    analysis: str(raw.analysis),
    reply:
      reply && typeof reply.body === "string" && reply.body.trim()
        ? { destination: reply.destination === "github" ? "github" : "jira", target: str(reply.target), body: reply.body }
        : null,
    nextActions: list(raw.nextActions),
    recommendation: (["reply", "ask-info", "repro", "fix", "none"].includes(raw.recommendation as string)
      ? raw.recommendation
      : "none") as OncallTriage["recommendation"],
    recommendationReason: str(raw.recommendationReason),
    repro:
      raw.repro && typeof raw.repro === "object" && typeof (raw.repro as { prompt?: unknown }).prompt === "string" && (raw.repro as { prompt: string }).prompt.trim()
        ? { prompt: (raw.repro as { prompt: string }).prompt.trim().slice(0, 12000) }
        : null,
    fixable: raw.fixable === true,
    repo: typeof raw.repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(raw.repo) ? raw.repo : null,
  };
}

function findingId(source: string, rule: string, where: string, quote: string): string {
  return createHash("sha1").update([source, rule, where, quote.replace(/\s+/g, " ").trim().toLowerCase()].join("\0")).digest("hex").slice(0, 12);
}

const REVIEW_RULES = ["cuts", "framing", "omissions", "craft", "ai-tells", "claims", "accuracy", "structure"];
const REVIEW_SEVERITIES: Array<OncallReviewFinding["severity"]> = ["blocker", "high", "medium", "low"];

function parseReviewFindings(raw: Record<string, unknown>): OncallReviewFinding[] {
  const list = Array.isArray(raw.findings) ? raw.findings : [];
  return list
    .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && typeof (f as Record<string, unknown>).quote === "string")
    .map((f) => {
      const quote = String(f.quote).trim();
      const rule = REVIEW_RULES.includes(String(f.rule)) ? String(f.rule) : "craft";
      const where: OncallReviewFinding["where"] = f.where === "analysis" ? "analysis" : "reply";
      return {
        id: findingId("self-review", rule, where, quote),
        source: "self-review" as const,
        rule,
        severity: REVIEW_SEVERITIES.includes(f.severity as OncallReviewFinding["severity"])
          ? (f.severity as OncallReviewFinding["severity"])
          : "medium",
        where,
        quote,
        issue: typeof f.issue === "string" ? f.issue : "",
        suggestion: typeof f.suggestion === "string" && f.suggestion.trim() ? f.suggestion : undefined,
      };
    })
    .filter((f) => f.quote);
}

function valeReviewFindings(where: OncallReviewFinding["where"], alerts: ValeAlert[]): OncallReviewFinding[] {
  return alerts.map((a) => ({
    id: findingId("vale", a.check, where, `${a.line}:${a.match}`),
    source: "vale" as const,
    rule: a.check,
    severity: (a.severity === "error" ? "high" : a.severity === "warning" ? "medium" : "low") as OncallReviewFinding["severity"],
    where,
    quote: a.match,
    issue: a.message,
    line: a.line,
  }));
}

/** Same policy as the docs loop: Vale and medium craft are fixed; Blocker/High, claims, accuracy and omissions go to the user. */
function classifyReview(findings: OncallReviewFinding[]): { autoFix: OncallReviewFinding[]; forYou: OncallReviewFinding[] } {
  const autoFix: OncallReviewFinding[] = [];
  const forYou: OncallReviewFinding[] = [];
  for (const f of findings) {
    // Missing facts, unsupported claims and wrong facts need the engineer; never let the agent invent them.
    if (f.rule === "claims" || f.rule === "accuracy" || f.rule === "omissions" || f.severity === "blocker" || f.severity === "high") forYou.push(f);
    else if (f.source === "vale" || f.severity === "medium" || f.rule === "structure") autoFix.push(f);
  }
  return { autoFix, forYou };
}

function emptyReview(summary: string, clean: boolean): OncallReview {
  return { at: new Date().toISOString(), summary, findings: [], forYou: [], autoFixed: 0, fixLog: "", valeBefore: 0, valeAfter: 0, remainingVale: [], clean };
}

/** Vale plus a read-only reviewer, then one fix pass by the triage agent. Never fails the job. */
async function reviewHelpTriage(paseo: PaseoApi, jobId: string, agentId: string, triage: OncallTriage): Promise<{ triage: OncallTriage; review: OncallReview }> {
  const job = (await loadState()).oncall.jobs[jobId];
  if (!job) return { triage, review: emptyReview("Writing review skipped: the job is gone.", false) };

  const [ticket, links, selfReview] = await Promise.all([
    getTicket(job.target).catch(() => null),
    remoteLinks(job.target).catch(() => []),
    guidePrompt(/self-review/i).catch(() => ""),
  ]);

  const [valeAnalysis, valeReply] = await Promise.all([
    triage.analysis.trim() ? runValeText(triage.analysis, "analysis").catch(() => []) : Promise.resolve([] as ValeAlert[]),
    triage.reply?.body.trim() ? runValeText(triage.reply.body, triage.reply.destination === "jira" ? "jira" : "md").catch(() => []) : Promise.resolve([] as ValeAlert[]),
  ]);
  const initialVale = [...valeReviewFindings("analysis", valeAnalysis), ...valeReviewFindings("reply", valeReply)];

  let selfFindings: OncallReviewFinding[] = [];
  let summary = "";
  if (!ticket || !selfReview) {
    summary = !ticket ? "Writing review skipped: the ticket could not be read." : "Writing review skipped: the writing guide is unavailable.";
  } else {
    const reviewerName = profileName("reviewer");
    const profile = await findProfile(paseo, reviewerName).catch(() => null);
    if (!profile) {
      summary = `Writing review skipped: no agent profile named "${reviewerName}".`;
    } else {
      const workspaceId = await homeWorkspace(paseo, "oncall");
      const reviewer = await paseo.workspaces.ref(workspaceId).agents.create({
        config: agentConfigFromProfile(profile),
        title: `Review ${job.target}`.slice(0, 60),
        labels: { role: "oncall-review" },
        metadata: { [META]: { role: "oncall-review", job: jobId } },
        background: true,
      });
      try {
        const raw = await runTurnJson(paseo, reviewer.id, helpReviewPrompt({ ticket, links, triage, selfReview }), "findings", {
          timeoutMs: AI_REVIEW_TIMEOUT_MS,
          who: "The writing reviewer",
        });
        selfFindings = parseReviewFindings(raw);
        summary = typeof raw.summary === "string" ? raw.summary : "";
      } catch (error) {
        summary = `Writing review skipped: ${(error as Error).message}`;
      } finally {
        await paseo.agents.ref(reviewer.id).archive().catch(() => undefined);
      }
    }
  }

  const findings = [...initialVale, ...selfFindings];
  const { autoFix, forYou } = classifyReview(findings);
  let finalTriage = triage;
  let fixLog = "";
  let remainingVale = initialVale;
  let fixed = false;

  if (autoFix.length) {
    const current = (await loadState()).oncall.jobs[jobId];
    if (!current || current.agentId !== agentId || current.state !== "running") {
      return { triage, review: emptyReview("Writing review skipped: a newer triage replaced this one.", false) };
    }
    await updateState((s) => {
      const j = s.oncall.jobs[jobId];
      if (j && j.agentId === agentId && j.state === "running") j.stage = "fixing";
    });
    // One pass for the review items, then at most one more pass for Vale alerts the first pass left.
    let items = autoFix;
    for (let attempt = 0; attempt < 2 && items.length; attempt += 1) {
      try {
        const raw = await runTurnJson(paseo, agentId, helpFixPrompt(items), "summary", { timeoutMs: AI_FIX_TIMEOUT_MS, who: "The triage agent" });
        // The fix pass may only change these two fields; merge so a missing or partial reply cannot drop the rest.
        const revised = parseTriage(JSON.stringify(raw));
        finalTriage = {
          ...finalTriage,
          analysis: revised.analysis || finalTriage.analysis,
          reply: revised.reply ?? finalTriage.reply,
        };
        const log = typeof raw.fixLog === "string" ? raw.fixLog : "";
        fixLog = [fixLog, log].filter(Boolean).join("\n");
        fixed = true;
        const [afterAnalysis, afterReply] = await Promise.all([
          finalTriage.analysis.trim() ? runValeText(finalTriage.analysis, "analysis").catch(() => []) : Promise.resolve([] as ValeAlert[]),
          finalTriage.reply?.body.trim() ? runValeText(finalTriage.reply.body, finalTriage.reply.destination === "jira" ? "jira" : "md").catch(() => []) : Promise.resolve([] as ValeAlert[]),
        ]);
        remainingVale = [...valeReviewFindings("analysis", afterAnalysis), ...valeReviewFindings("reply", afterReply)];
        items = remainingVale;
      } catch (error) {
        fixLog = [fixLog, `Fix pass failed: ${(error as Error).message}`].filter(Boolean).join("\n");
        break;
      }
    }
  }

  const reviewed = !summary.startsWith("Writing review skipped");
  return {
    triage: finalTriage,
    review: {
      at: new Date().toISOString(),
      summary,
      findings,
      forYou,
      autoFixed: fixed ? autoFix.length : 0,
      fixLog,
      valeBefore: initialVale.length,
      valeAfter: remainingVale.length,
      remainingVale,
      clean: reviewed && forYou.length === 0 && remainingVale.length === 0 && (autoFix.length === 0 || fixed),
    },
  };
}

const DEPENDABOT_REASONS = ["fix_started", "inaccurate", "no_bandwidth", "not_used", "tolerable_risk"];
const CODE_SCANNING_REASONS = ["false positive", "won't fix", "used in tests"];

export function parseSecurityVerdict(text: string): SecurityVerdict {
  const raw = extractJsonObject(text, "action");
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const action = (["fix", "covered", "dismiss", "none", "wait"].includes(raw.action as string) ? raw.action : "none") as SecurityVerdict["action"];
  const alertRaw = raw.alert as { type?: string; number?: unknown } | null | undefined;
  const alert =
    alertRaw && (alertRaw.type === "dependabot" || alertRaw.type === "code-scanning") && Number.isInteger(Number(alertRaw.number))
      ? { type: alertRaw.type as "dependabot" | "code-scanning", number: Number(alertRaw.number) }
      : null;
  const reasons = alert?.type === "code-scanning" ? CODE_SCANNING_REASONS : DEPENDABOT_REASONS;
  return {
    action,
    kind: raw.kind === "bump" || raw.kind === "code" ? raw.kind : action === "fix" ? "code" : null,
    repo: /^[\w.-]+\/[\w.-]+$/.test(str(raw.repo)) ? str(raw.repo) : null,
    summary: str(raw.summary),
    fix: str(raw.fix),
    coveredBy: /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(str(raw.coveredBy)) ? str(raw.coveredBy) : null,
    alert,
    dismissReason: reasons.includes(str(raw.dismissReason)) ? str(raw.dismissReason) : null,
    dismissComment: str(raw.dismissComment),
    risk: str(raw.risk),
    urgency: (["now", "this-week", "can-wait"].includes(raw.urgency as string) ? raw.urgency : "can-wait") as SecurityVerdict["urgency"],
  };
}

/** What a bot-PR analysis says to do, parsed from its trailing JSON verdict. */
export function parsePrVerdict(text: string): PrVerdict {
  const raw = extractJsonObject(text, "recommendation");
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (!["merge", "fix", "wait"].includes(raw.recommendation as string)) throw new Error("no recommendation verdict");
  return {
    recommendation: raw.recommendation as PrVerdict["recommendation"],
    rationale: str(raw.rationale).slice(0, 500),
  };
}

/** Turn hook: an on-call job agent finished. */
export async function onJobDone(paseo: PaseoApi, agentId: string, jobId: string, text: string | null, ok: boolean): Promise<void> {
  const job = (await loadState()).oncall.jobs[jobId];
  // Only the job's first completion counts: once collected, the session is an ordinary one the user
  // may unarchive and keep talking to without it being re-archived or its result overwritten.
  // `reviewing` covers the follow-up turn the writing review sends to the same agent.
  if (!job || job.agentId !== agentId || job.state !== "running" || job.reviewing) return;
  const patch: Partial<OncallJob> = { state: "done", text: text ?? "", error: undefined };
  if (!ok || !text) Object.assign(patch, { state: "failed", error: "The agent did not finish." });
  else if (job.kind === "help-triage" || job.kind === "issue-triage") {
    try {
      patch.triage = parseTriage(text);
    } catch (error) {
      Object.assign(patch, { state: "failed", error: (error as Error).message });
    }
  } else if (job.kind === "security-analysis") {
    // The verdict is optional: older or malformed answers still show as plain analysis.
    try {
      patch.verdict = parseSecurityVerdict(text);
    } catch {
      patch.verdict = undefined;
    }
  } else if (job.kind === "botpr-analysis") {
    // Optional structured verdict; older answers fall back to the trailing RECOMMENDATION line.
    try {
      patch.prVerdict = parsePrVerdict(text);
    } catch {
      patch.prVerdict = undefined;
    }
  }

  // HELP drafts get a Vale pass plus a read-only review before the engineer sees them.
  let review: OncallReview | undefined;
  if (patch.state === "done" && job.kind === "help-triage" && patch.triage) {
    await updateState((s) => {
      const j = s.oncall.jobs[jobId];
      if (j && j.agentId === agentId && j.state === "running") {
        j.reviewing = true;
        j.stage = "reviewing";
      }
    });
    try {
      const result = await reviewHelpTriage(paseo, jobId, agentId, patch.triage);
      patch.triage = result.triage;
      review = result.review;
    } catch (error) {
      review = emptyReview(`Writing review failed: ${(error as Error).message}.`, false);
    }
  }

  // A newer triage may have replaced this one while the review ran.
  const latest = (await loadState()).oncall.jobs[jobId];
  if (!latest || latest.agentId !== agentId) return;

  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) Object.assign(j, patch, { reviewing: false, stage: undefined, review });
  });
  // The agent stays open in the pinned "On-call" workspace so the page's "Open agent" button can
  // focus it; pruneOncallAgents archives stale ones later.

  if (patch.state === "done" && job.kind === "help-triage") {
    // Team convention: triaged tickets get the triage label. Re-read `updated` afterwards so our own
    // write does not trigger a re-triage.
    await addLabel(job.target, ONCALL.triageLabel).catch((e) => console.error(`[oncall] label ${job.target}:`, e));
    const fresh = await getTicket(job.target).catch(() => null);
    if (fresh) {
      await updateState((s) => {
        const j = s.oncall.jobs[jobId];
        if (j) j.basedOn = fresh.updated;
        const item = s.oncall.help.items[job.target];
        if (item) item.updated = fresh.updated;
      });
    }
    await notify("HELP ticket triaged", `${job.target}: ${patch.triage?.summary ?? "ready"}`.slice(0, 180), `oncall:${jobId}:${job.basedOn}`);
  }
}

// ---------- HELP queue ----------

async function triageTicket(paseo: PaseoApi, ticket: JiraTicket): Promise<void> {
  const [links, policy] = await Promise.all([remoteLinks(ticket.key), teamFile(ONCALL.triagePolicyPath)]);
  await launchJob(paseo, {
    id: `help:${ticket.key}`,
    kind: "help-triage",
    target: ticket.key,
    title: `Triage ${ticket.key}`,
    prompt: helpTriagePrompt(ticket, links, policy),
    basedOn: ticket.updated,
  });
}

async function pollHelp(paseo: PaseoApi, autoJobs: boolean): Promise<void> {
  const [filter, ...columns] = await Promise.all([
    quickFilterJql(ONCALL.boardId, ONCALL.helpQuickFilterId),
    ...ONCALL.columns.map((c) => columnStatusIds(ONCALL.boardId, c)),
  ]);
  const statuses = columns.flat();
  const jql = `(${filter}) AND status in (${statuses.join(",")}) AND (assignee is EMPTY OR assignee = currentUser() OR assignee = "${ONCALL.teamAssignee}")`;
  const { tickets } = await boardTickets(ONCALL.boardId, jql, 50);
  const state = await loadState();
  const picked = await Promise.all(state.oncall.picked.map((k) => getTicket(k).catch(() => null)));
  const all = new Map<string, { ticket: JiraTicket; picked: boolean }>();
  for (const t of tickets) all.set(t.key, { ticket: t, picked: false });
  for (const t of picked) if (t) all.set(t.key, { ticket: t, picked: true });

  await updateState((s) => {
    for (const item of Object.values(s.oncall.help.items)) item.active = false;
    for (const { ticket: t, picked: p } of all.values()) {
      s.oncall.help.items[t.key] = {
        key: t.key,
        url: t.url,
        summary: t.summary,
        status: t.status,
        priority: t.priority,
        type: t.type,
        assignee: t.assignee,
        reporter: t.reporter,
        updated: t.updated,
        picked: p,
        active: true,
      };
    }
    s.oncall.help.lastPoll = new Date().toISOString();
    s.oncall.help.error = undefined;
  });

  if (!autoJobs) return;
  const jobs = (await loadState()).oncall.jobs;
  for (const { ticket } of all.values()) {
    const job = jobs[`help:${ticket.key}`];
    if (job?.state === "running") continue;
    if (job && job.basedOn === ticket.updated) continue;
    await triageTicket(paseo, ticket).catch((e) => console.error(`[oncall] triage ${ticket.key}:`, e));
  }
}

// ---------- dashboard ----------

let dashboardCache: Dashboard | null = null;

export function cachedDashboard(): Dashboard | null {
  return dashboardCache;
}

export function section(title: string): DashboardSection | undefined {
  return dashboardCache?.sections[title];
}

// ---------- live overlay on the published dashboard ----------
// The dashboard is published Mon/Wed/Fri; each sync re-checks its items on GitHub so things that
// were merged, closed or fixed since then disappear, and CI reflects the current state.

/** Why a bot PR can't simply be approved and merged from here (null = nothing in the way). */
export interface BotPrReview {
  approvedByMe: boolean;
  waitingOn: string[];
  autoMerge: boolean;
  /** Approved by you, but GitHub still requires someone else's review (e.g. CODEOWNERS for docs). */
  needsOthers: boolean;
  /** Short status for the card, or null. */
  label: string | null;
}

function botPrReview(r: { approvedByMe: boolean; waitingOn: string[]; autoMerge: boolean; reviewDecision: string | null; mergeState: string }): BotPrReview {
  const needsOthers = r.reviewDecision === "REVIEW_REQUIRED" && (r.approvedByMe || r.waitingOn.length > 0) && r.mergeState === "BLOCKED";
  const who = r.waitingOn.length ? r.waitingOn.join(", ") : "another reviewer";
  let label: string | null = null;
  if (needsOthers) label = `${r.approvedByMe ? "Approved by you · " : ""}needs review from ${who}${r.autoMerge ? " · auto-merge on" : ""}`;
  else if (r.autoMerge) label = "Auto-merge on";
  return { approvedByMe: r.approvedByMe, waitingOn: r.waitingOn, autoMerge: r.autoMerge, needsOthers, label };
}

interface LiveState {
  prs: Map<string, { state: string; ci: string; review: BotPrReview }>;
  issues: Map<string, string>;
  /** Open Dependabot advisory ids per full repo name; missing repo = unknown (keep rows). */
  openAlerts: Map<string, Set<string>>;
  /** Short display name (TF, SDK, …) → owner/name, from the team config. */
  repoByDisplay: Map<string, string>;
}

let live: LiveState = { prs: new Map(), issues: new Map(), openAlerts: new Map(), repoByDisplay: new Map() };

const CI_LABEL: Record<string, string> = { SUCCESS: "Passing", FAILURE: "Failing", PENDING: "Pending", NONE: "Unknown" };

async function refreshLiveState(): Promise<void> {
  const next: LiveState = { prs: new Map(), issues: new Map(), openAlerts: new Map(), repoByDisplay: new Map() };
  const config = JSON.parse(await teamFile(ONCALL.teamConfigPath).catch(() => "{}")) as { repositories?: Array<{ name: string; display: string }> };
  for (const r of config.repositories ?? []) next.repoByDisplay.set(r.display, r.name);

  const prUrls = rawBotPrRows().map((r) => r.url);
  const issueUrls = (section("Triage queue")?.tables[0]?.rows ?? []).map((r) => r["GitHub issue"]?.url).filter((u): u is string => !!u);
  await Promise.all([
    ...prUrls.map(async (url) => {
      const status = await prReviewStatus(url, await viewerLoginCached());
      if (status) next.prs.set(url, { state: status.state, ci: CI_LABEL[status.ci] ?? status.ci, review: botPrReview(status) });
    }),
    ...issueUrls.map(async (url) => {
      const out = await tryRun("gh", ["issue", "view", url, "--json", "state", "--jq", ".state"]);
      if (out?.trim()) next.issues.set(url, out.trim());
    }),
    ...[...new Set((section("Security alerts")?.tables[0]?.rows ?? []).filter((r) => /dependabot/i.test(r.Scope?.text ?? "")).map((r) => next.repoByDisplay.get(r.Repo?.text ?? "")).filter((n): n is string => !!n))].map(
      async (repo) => {
        const out = await tryRun("gh", ["api", `repos/${repo}/dependabot/alerts?state=open&per_page=100`, "--paginate", "--jq", ".[].security_advisory.ghsa_id"]);
        if (out !== null) next.openAlerts.set(repo, new Set(out.split("\n").map((l) => l.trim()).filter(Boolean)));
      },
    ),
  ]);
  live = next;
}

/** Items the dashboard lists that are resolved on GitHub now. */
export function resolvedSincePublished(): { prs: number; issues: number; alerts: number } {
  return {
    prs: rawBotPrRows().filter((r) => isGone(live.prs.get(r.url)?.state)).length,
    issues: (section("Triage queue")?.tables[0]?.rows ?? []).filter((r) => live.issues.get(r["GitHub issue"]?.url ?? "") === "CLOSED").length,
    alerts: (section("Security alerts")?.tables[0]?.rows ?? []).filter((r) => !alertStillOpen(r)).length,
  };
}

function isGone(state: string | undefined): boolean {
  return state === "MERGED" || state === "CLOSED";
}

export function issueStillOpen(url: string): boolean {
  return live.issues.get(url) !== "CLOSED";
}

export function alertStillOpen(row: Record<string, { text: string; url: string | null }>): boolean {
  if (!/dependabot/i.test(row.Scope?.text ?? "")) return true;
  const repo = live.repoByDisplay.get(row.Repo?.text ?? "");
  const open = repo ? live.openAlerts.get(repo) : undefined;
  return open === undefined ? true : open.has(row.Rule?.text ?? "");
}

/** Bot PRs as published (no live overlay). */
function rawBotPrRows() {
  const bot = section("Open PRs")?.subsections.find((s) => s.title === "Bot PRs");
  return (bot?.tables[0]?.rows ?? []).map((r) => ({
    url: r.PR?.url ?? "",
    label: r.PR?.text ?? "",
  })).filter((r) => r.url);
}

/** Bot PRs still open on GitHub, with live CI. */
export function botPrRows() {
  const bot = section("Open PRs")?.subsections.find((s) => s.title === "Bot PRs");
  return (bot?.tables[0]?.rows ?? []).map((r) => ({
    url: r.PR?.url ?? "",
    label: r.PR?.text ?? "",
    title: r.Title?.text ?? "",
    opened: r.Opened?.text ?? "",
    ci: live.prs.get(r.PR?.url ?? "")?.ci ?? r.CI?.text ?? "",
    size: r.Size?.text ?? "",
    bucket: r.Bucket?.text ?? "",
    notes: r.Notes?.text ?? "",
    review: live.prs.get(r.PR?.url ?? "")?.review ?? null,
  })).filter((r) => r.url && !isGone(live.prs.get(r.url)?.state));
}

/** Safe to approve and merge from here: low-risk bucket, CI passing, and nobody else's review required. */
export function isSafeBotPr(row: { bucket: string; ci: string; review?: BotPrReview | null }): boolean {
  return ONCALL.safeBuckets.includes(row.bucket.toLowerCase()) && row.ci.toLowerCase() === "passing" && !row.review?.needsOthers;
}

async function syncDashboard(paseo: PaseoApi, autoJobs: boolean): Promise<void> {
  dashboardCache = await fetchDashboard();
  await refreshLiveState().catch((e) => console.error("[oncall] live state:", e));
  await updateState((s) => {
    s.oncall.dashboard = { fetchedAt: dashboardCache!.fetchedAt, updated: dashboardCache!.updated, sha: dashboardCache!.sha };
  });
  // Linked GitHub issues: skip closed ones and those the team is already handling; triage the rest once.
  const rows = (section("Triage queue")?.tables[0]?.rows ?? []).filter((r) => issueStillOpen(r["GitHub issue"]?.url ?? ""));
  const handled = await Promise.all(
    rows.map(async (r) => [r["GitHub issue"]?.url ?? "", await issueHandledReason(r).catch(() => null)] as const),
  );
  await updateState((s) => {
    s.oncall.issueHandled = Object.fromEntries(handled.filter(([u]) => u).map(([u, reason]) => [u, { reason, at: new Date().toISOString() }]));
  });
  if (!autoJobs) return;
  const state = await loadState();
  const jobs = state.oncall.jobs;
  const policy = await teamFile(ONCALL.triagePolicyPath);

  const handledMap = new Map(handled);
  for (const r of rows) {
    const url = r["GitHub issue"]?.url;
    if (!url || jobs[`issue:${url}`] || handledMap.get(url)) continue;
    const tickets = (r.Tickets?.links ?? []).map((l) => l.text);
    await launchJob(paseo, {
      id: `issue:${url}`,
      kind: "issue-triage",
      target: url,
      title: `Triage ${r["GitHub issue"].text}`,
      prompt: issueTriagePrompt({ url, tickets, status: r["Ticket status"]?.text ?? "", description: r.Description?.text ?? "" }, policy),
      basedOn: r["Ticket status"]?.text,
    }).catch((e) => console.error(`[oncall] issue ${url}:`, e));
  }

  // Failing bot PRs (except cluster-first, which just waits): diagnose once per CI state.
  const skill = await teamFile(ONCALL.dependencySkillPath).catch(() => "");
  for (const row of botPrRows()) {
    if (row.ci.toLowerCase() !== "failing" || row.bucket === "cluster-first") continue;
    const job = jobs[`pr:${row.url}`];
    if (job && job.basedOn === row.ci) continue;
    await launchJob(paseo, {
      id: `pr:${row.url}`,
      kind: "botpr-analysis",
      target: row.url,
      title: `Analyze ${row.label}`,
      prompt: botPrPrompt(row, skill),
      basedOn: row.ci,
    }).catch((e) => console.error(`[oncall] bot PR ${row.url}:`, e));
  }

  // Real nightly failures (not infrastructure noise): investigate once per run.
  for (const r of section("Test Suite")?.tables[0]?.rows ?? []) {
    const runUrl = r.Run?.url;
    const status = r.Status?.text ?? "";
    if (!runUrl || status.includes("🟡") || status.includes("🟢") || /noise/i.test(r.Summary?.text ?? "")) continue;
    if (jobs[`test:${runUrl}`]) continue;
    await launchJob(paseo, {
      id: `test:${runUrl}`,
      kind: "test-investigation",
      target: runUrl,
      title: `Investigate ${r.Run?.text ?? "test run"}`,
      prompt: testInvestigationPrompt({ runUrl, date: r.Date?.text ?? "", summary: r.Summary?.text ?? "" }),
    }).catch((e) => console.error(`[oncall] test ${runUrl}:`, e));
  }
}

// ---------- "already handled" detection for linked GitHub issues ----------

let teamCache: { at: number; members: Set<string>; bots: Set<string> } | null = null;

async function teamLogins(): Promise<{ members: Set<string>; bots: Set<string> }> {
  if (teamCache && Date.now() - teamCache.at < 60 * 60 * 1000) return teamCache;
  const config = JSON.parse(await teamFile(ONCALL.teamConfigPath)) as {
    members?: Array<{ github_login?: string }>;
    bot_logins?: string[];
  };
  teamCache = {
    at: Date.now(),
    members: new Set((config.members ?? []).map((m) => (m.github_login ?? "").toLowerCase()).filter(Boolean)),
    bots: new Set((config.bot_logins ?? []).map((b) => b.toLowerCase())),
  };
  return teamCache;
}

/**
 * Why an issue needs no reply from the on-call right now, or null:
 * a linked ticket is assigned to someone else or has moved past "new" (In Progress, Blocked,
 * Waiting for Reporter, Resolved…), or a team member wrote the last human comment on GitHub.
 */
async function issueHandledReason(row: Record<string, { text: string; url: string | null; links: Array<{ text: string; url: string }> }>): Promise<string | null> {
  const url = row["GitHub issue"]?.url;
  if (!url) return null;
  const me = await myself().catch(() => null);
  const ownAccounts = new Set([me?.name, ONCALL.teamAssignee].filter(Boolean) as string[]);
  for (const key of (row.Tickets?.links ?? []).map((l) => l.text)) {
    const ticket = await getTicket(key).catch(() => null);
    if (!ticket) continue;
    if (ticket.assigneeName && !ownAccounts.has(ticket.assigneeName)) return `${key} is assigned to ${ticket.assignee}`;
    if (ticket.statusCategory && ticket.statusCategory !== "new") return `${key} is ${ticket.status}`;
  }
  const { members, bots } = await teamLogins();
  const out = await tryRun("gh", ["issue", "view", url, "--json", "author,comments"]);
  if (out) {
    const issue = JSON.parse(out) as { author?: { login: string }; comments: Array<{ author?: { login: string } }> };
    const isBot = (login: string) => bots.has(login.toLowerCase()) || /\[bot\]$|bot$|^svc-/i.test(login);
    const lastHuman = [...issue.comments].reverse().find((c) => c.author?.login && !isBot(c.author.login));
    const login = lastHuman?.author?.login;
    if (login && members.has(login.toLowerCase()) && login !== issue.author?.login) return `@${login} (team) replied last on GitHub`;
  }
  return null;
}

// ---------- sync loop ----------

let syncing = false;

/** Finished on-call job agents older than this are archived so the pinned workspace does not grow forever. */
const JOB_AGENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Archives the job agents of finished, week-old on-call jobs (fix and repro agents keep their own lifecycle). */
export async function pruneOncallAgents(paseo: PaseoApi): Promise<void> {
  const { oncall } = await loadState();
  const now = Date.now();
  await Promise.all(
    Object.values(oncall.jobs).map(async (job) => {
      if (job.state === "running" || !job.agentId || job.repro?.state === "running") return;
      if (now - new Date(job.startedAt).getTime() < JOB_AGENT_TTL_MS) return;
      await paseo.agents.ref(job.agentId).archive().catch(() => undefined);
    }),
  );
}

/** Refreshes the HELP queue and the dashboard; launches automatic jobs only while on call. */
export async function syncOncall(paseo: PaseoApi, options: { force?: boolean } = {}): Promise<{ ok: boolean; message: string }> {
  if (syncing) return { ok: false, message: "A refresh is already running." };
  const state = await loadState();
  const active = isActive(oncallStatus(state.oncall));
  if (!options.force && !active) return { ok: false, message: "Not on call right now." };
  syncing = true;
  const errors: string[] = [];
  try {
    await pollHelp(paseo, active).catch(async (e) => {
      errors.push(`HELP queue: ${(e as Error).message}`);
      await updateState((s) => {
        s.oncall.help.error = (e as Error).message;
      });
    });
    await syncDashboard(paseo, active).catch(async (e) => {
      errors.push(`Dashboard: ${(e as Error).message}`);
      await updateState((s) => {
        s.oncall.dashboard = { ...(s.oncall.dashboard ?? { fetchedAt: "", updated: null, sha: null }), error: (e as Error).message };
      });
    });
  } finally {
    syncing = false;
  }
  void pruneOncallAgents(paseo).catch((e) => console.error("[oncall] prune:", e));
  return errors.length ? { ok: false, message: errors.join(" · ") } : { ok: true, message: active ? "Refreshed; automatic triage is running for new items." : "Refreshed (not on call, so nothing was triaged automatically)." };
}

/** Called every few minutes: syncs when on call and the last poll is older than the interval. */
export async function oncallTick(paseo: PaseoApi): Promise<void> {
  if (!feature("oncall")) return;
  const state = await loadState();
  if (!isActive(oncallStatus(state.oncall))) return;
  const last = state.oncall.help.lastPoll ? new Date(state.oncall.help.lastPoll).getTime() : 0;
  if (Date.now() - last < ONCALL.pollIntervalMs && dashboardCache) return;
  await syncOncall(paseo);
}

// ---------- schedule ----------

export async function setWeek(on: boolean, monday?: string): Promise<{ ok: boolean; message: string }> {
  const week = monday ?? mondayOf(new Date());
  await updateState((s) => {
    s.oncall.weeks = on ? [...new Set([...s.oncall.weeks, week])] : s.oncall.weeks.filter((w) => w !== week);
  });
  if (on) await logActivity(`On call for the week of ${week}`);
  return { ok: true, message: on ? `On call for the week of ${week} (Mon–Fri, ${ONCALL.startHour}:00–${ONCALL.endHour}:00).` : `Off call for the week of ${week}.` };
}

/** Cover the rest of today, or a whole working day (YYYY-MM-DD). */
export async function addCover(day?: string): Promise<{ ok: boolean; message: string }> {
  const now = new Date();
  let from: Date;
  let until: Date;
  if (day) {
    const [y, m, d] = day.split("-").map(Number);
    if (!y || !m || !d) return { ok: false, message: "Use a date like 2026-12-03." };
    const date = new Date(y, m - 1, d);
    from = startOfWorkday(date);
    until = endOfWorkday(date);
  } else {
    from = now;
    until = endOfWorkday(now);
    if (until <= now) return { ok: false, message: "Working hours are over for today." };
  }
  await updateState((s) => {
    s.oncall.covers = [...s.oncall.covers.filter((c) => new Date(c.until) > now), { from: from.toISOString(), until: until.toISOString() }];
  });
  await logActivity(`Covering on-call from ${from.toLocaleString()} until ${until.toLocaleString()}`);
  return { ok: true, message: `Covering until ${until.toLocaleString()}.` };
}

export async function removeCover(from: string): Promise<{ ok: boolean; message: string }> {
  await updateState((s) => {
    s.oncall.covers = s.oncall.covers.filter((c) => c.from !== from);
  });
  return { ok: true, message: "Cover removed." };
}

// ---------- user actions ----------

export async function pickTicket(paseo: PaseoApi, rawKey: string): Promise<{ ok: boolean; message: string }> {
  const key = rawKey.trim().toUpperCase().replace(/^.*\/browse\//, "");
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return { ok: false, message: "Enter a ticket key like HELP-123456." };
  const ticket = await getTicket(key);
  await updateState((s) => {
    s.oncall.picked = [...new Set([...s.oncall.picked, key])];
    s.oncall.help.items[key] = {
      key,
      url: ticket.url,
      summary: ticket.summary,
      status: ticket.status,
      priority: ticket.priority,
      type: ticket.type,
      assignee: ticket.assignee,
      reporter: ticket.reporter,
      updated: ticket.updated,
      picked: true,
      active: true,
    };
  });
  await triageTicket(paseo, ticket);
  await logActivity(`Picked up ${key}: ${ticket.summary}`);
  return { ok: true, message: `Picked up ${key}; triage started.` };
}

export async function unpickTicket(key: string): Promise<{ ok: boolean; message: string }> {
  await updateState((s) => {
    s.oncall.picked = s.oncall.picked.filter((k) => k !== key);
    const item = s.oncall.help.items[key];
    if (item) item.picked = false;
  });
  return { ok: true, message: `Stopped tracking ${key} manually.` };
}

/** Manually (re)run a job: re-triage, analyze a bot PR, investigate a run, analyze an alert. */
export async function runJob(paseo: PaseoApi, input: { kind: OncallJobKind; target: string }): Promise<{ ok: boolean; message: string }> {
  const { kind, target } = input;
  if (kind === "help-triage") {
    await triageTicket(paseo, await getTicket(target));
  } else if (kind === "issue-triage") {
    const row = (section("Triage queue")?.tables[0]?.rows ?? []).find((r) => r["GitHub issue"]?.url === target);
    await launchJob(paseo, {
      id: `issue:${target}`,
      kind,
      target,
      title: `Triage ${row?.["GitHub issue"]?.text ?? target}`,
      prompt: issueTriagePrompt(
        { url: target, tickets: (row?.Tickets?.links ?? []).map((l) => l.text), status: row?.["Ticket status"]?.text ?? "", description: row?.Description?.text ?? "" },
        await teamFile(ONCALL.triagePolicyPath),
      ),
      basedOn: row?.["Ticket status"]?.text,
    });
  } else if (kind === "botpr-analysis") {
    const row = botPrRows().find((r) => r.url === target);
    if (!row) return { ok: false, message: "That PR is not in the current dashboard." };
    await launchJob(paseo, { id: `pr:${target}`, kind, target, title: `Analyze ${row.label}`, prompt: botPrPrompt(row, await teamFile(ONCALL.dependencySkillPath).catch(() => "")), basedOn: row.ci });
  } else if (kind === "test-investigation") {
    const r = (section("Test Suite")?.tables[0]?.rows ?? []).find((x) => x.Run?.url === target);
    await launchJob(paseo, { id: `test:${target}`, kind, target, title: `Investigate ${r?.Run?.text ?? "test run"}`, prompt: testInvestigationPrompt({ runUrl: target, date: r?.Date?.text ?? "", summary: r?.Summary?.text ?? "" }) });
  } else if (kind === "security-analysis") {
    const r = (section("Security alerts")?.tables[0]?.rows ?? []).find((x) => `${x.Repo?.text}:${x.Rule?.text}` === target);
    if (!r) return { ok: false, message: "That alert is not in the current dashboard." };
    await launchJob(paseo, {
      id: `sec:${target}`,
      kind,
      target,
      title: `Analyze ${r.Rule?.text ?? "alert"}`,
      prompt: securityPrompt({ repo: r.Repo?.text ?? "", scope: r.Scope?.text ?? "", severity: r.Severity?.text ?? "", rule: r.Rule?.text ?? "", ruleUrl: r.Rule?.url ?? null, description: r.Description?.text ?? "" }),
    });
  } else {
    return { ok: false, message: "Unsupported job." };
  }
  return { ok: true, message: "Started." };
}

/** Posts the (possibly edited) draft reply to Jira or GitHub. */
export async function postReply(jobId: string, body: string): Promise<{ ok: boolean; message: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  const reply = job?.triage?.reply;
  if (!job || !reply) return { ok: false, message: "No draft reply for this item." };
  if (!body.trim()) return { ok: false, message: "The reply is empty." };
  // The user may have edited the draft after the review; surface what Vale still sees, but don't block.
  const writingWarnings = (await runValeText(body, reply.destination === "jira" ? "jira" : "md").catch(() => [])).length;
  let url: string;
  if (reply.destination === "jira") {
    const key = job.kind === "help-triage" ? job.target : reply.target;
    url = await addComment(key, body);
    const fresh = await getTicket(key).catch(() => null);
    await updateState((s) => {
      const j = s.oncall.jobs[jobId];
      if (j && fresh) j.basedOn = fresh.updated; // our own comment is not a reason to re-triage
    });
  } else {
    const target = job.kind === "issue-triage" ? job.target : reply.target;
    if (!/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/\d+/.test(target)) return { ok: false, message: "The draft has no valid GitHub target." };
    url = (await runWithStdin("gh", ["issue", "comment", target, "--body-file", "-"], body)).trim() || target;
  }
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.posted = { url, at: new Date().toISOString() };
  });
  await logActivity(`Replied on ${job.target}`);
  return { ok: true, message: writingWarnings ? `Reply posted. Vale still flags ${writingWarnings} writing item${writingWarnings === 1 ? "" : "s"}.` : "Reply posted." };
}

/** Branch key for a triage job's worktree: the HELP key, or for a GitHub issue its linked CLOUDP (else HELP) key. */
function ticketBranchKey(job: OncallJob): string | null {
  if (job.kind === "help-triage") return job.target;
  if (job.kind === "issue-triage") {
    const row = (section("Triage queue")?.tables[0]?.rows ?? []).find((r) => r["GitHub issue"]?.url === job.target);
    const keys = (row?.Tickets?.links ?? []).map((l) => l.text);
    return keys.find((k) => k.startsWith("CLOUDP-")) ?? keys[0] ?? null;
  }
  return null;
}

/** Implementer in a worktree on the ticket's branch (Jira key), from the triage. */
export async function startFix(paseo: PaseoApi, jobId: string): Promise<{ ok: boolean; message: string; agentId?: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  const triage = job?.triage;
  if (!job || !triage) return { ok: false, message: "Triage this item first." };
  if (job.fix) return { ok: false, message: "A fix is already in progress.", agentId: job.fix.agentId };
  if (!triage.repo) return { ok: false, message: "Triage could not tell which repo the fix belongs in." };
  if (!worktreesAllowed(triage.repo)) return { ok: false, message: `${triage.repo} is excluded from worktrees.` };
  const branch = ticketBranchKey(job);
  if (!branch) return { ok: false, message: "No Jira key is linked to this issue; create or link a ticket first." };
  const implementer = await findProfile(paseo, profileName("implementer"));
  if (!implementer) return { ok: false, message: `No agent profile named "${profileName("implementer")}".` };

  const root = await addRepoToPaseo(paseo, triage.repo);
  const { workspace } = await ticketWorktree(paseo, root, branch, `${branch}: on-call fix`);
  const prompt = `Fix this on-call item. You are on branch \`${branch}\` in a fresh worktree off the default branch; keep that branch name.

Item: ${job.target}
Summary: ${triage.summary}

Triage analysis:
${triage.analysis}

Suggested next actions:
${triage.nextActions.map((a) => `- ${a}`).join("\n") || "(none)"}

Follow the repository's conventions and run the focused tests. When the automated review passes, open the PR as a draft and include "Jira: ${branch}" in the description.${job.kind === "issue-triage" ? ` Reference the public issue ${job.target} with "Fixes" only if it fully resolves it.` : ""}`;
  const agent = await workspace.agents.create({
    config: agentConfigFromProfile(implementer),
    title: `${branch}: on-call fix`.slice(0, 60),
    prompt,
    labels: { role: "implementer", ticket: branch },
    metadata: { [META]: { role: "implementer", stage: "implementing", rounds: 0, ticket: branch } },
  });
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.fix = { agentId: agent.id, branch, at: new Date().toISOString() };
  });
  await logActivity(`Started a fix for ${job.target} on branch ${branch}`);
  return { ok: true, message: `Implementer started on branch ${branch}.`, agentId: agent.id };
}

/** Repro agent from the triage's repro brief: runs the reproduction, never touches Jira or GitHub. */
export async function startRepro(paseo: PaseoApi, jobId: string): Promise<{ ok: boolean; message: string; agentId?: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  const triage = job?.triage;
  if (!job || !triage) return { ok: false, message: "Triage this item first." };
  if (job.repro) return { ok: false, message: job.repro.state === "failed" ? "The repro agent failed; re-triage to get a fresh brief." : "A repro agent already exists.", agentId: job.repro.agentId };
  if (!triage.repro?.prompt) return { ok: false, message: "The triage did not produce a repro brief." };
  const implementer = await findProfile(paseo, profileName("implementer"));
  if (!implementer) return { ok: false, message: `No agent profile named "${profileName("implementer")}".` };

  const brief = triage.repro.prompt;
  const scratch = `./repro-${job.target.replace(/[^A-Za-z0-9-]+/g, "-")}`;
  const shared = `You are a reproduction agent for the on-call engineer. Reproduce the issue described below; do not fix it. Never comment, label, assign, transition, open PRs, push or message anyone. Keep every file you create under ${scratch}/ and leave command output in files there.

Ticket: ${job.target}
Summary: ${triage.summary}

Reproduction brief (self-contained; follow it exactly):
${brief}

Triage analysis for context:
${triage.analysis.slice(0, 12000)}

When done, report: whether you reproduced the issue (yes / no / partially), the exact steps that reproduce it, what you observed, and where you left the artifacts.`;
  const config = agentConfigFromProfile(implementer);
  const metadata = { [META]: { role: "oncall-repro", job: jobId } };
  const labels = { role: "oncall" };
  let agent: { id: string };
  let branch: string | null = null;
  if (triage.repo && worktreesAllowed(triage.repo)) {
    branch = `repro/${ticketBranchKey(job) ?? "oncall"}`;
    const root = await addRepoToPaseo(paseo, triage.repo);
    const { workspace } = await ticketWorktree(paseo, root, branch, `${branch}: repro`);
    agent = await workspace.agents.create({ config, title: `${branch}: repro`.slice(0, 60), prompt: `${shared}\n\nYou are in a fresh worktree of ${triage.repo} off the default branch; treat it as scratch space (still: no pushes, no PRs).`, labels, metadata, background: true });
  } else {
    const workspaceId = await homeWorkspace(paseo, "oncall");
    agent = await paseo.workspaces.ref(workspaceId).agents.create({ config, title: `Repro ${job.target}`.slice(0, 60), prompt: shared, labels, metadata, background: true });
  }
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.repro = { agentId: agent.id, branch, at: new Date().toISOString(), state: "running" };
  });
  await logActivity(`Started a repro agent for ${job.target}${branch ? ` on branch ${branch}` : ""}`);
  return { ok: true, message: "Repro agent started.", agentId: agent.id };
}

/** Posts a short info request on the ticket (separate from the drafted reply). */
export async function askForInfo(jobId: string, body: string): Promise<{ ok: boolean; message: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  if (!job?.triage) return { ok: false, message: "Triage this item first." };
  if (!body.trim()) return { ok: false, message: "The info request is empty." };
  let url: string;
  if (job.kind === "help-triage") {
    url = await addComment(job.target, body);
  } else if (job.kind === "issue-triage" && /github\.com\/[^/]+\/[^/]+\/issues\/\d+/.test(job.target)) {
    url = (await runWithStdin("gh", ["issue", "comment", job.target, "--body-file", "-"], body)).trim() || job.target;
  } else {
    return { ok: false, message: "This item has no ticket to ask on." };
  }
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.infoAsked = { at: new Date().toISOString(), url };
  });
  await logActivity(`Asked for missing information on ${job.target}`);
  return { ok: true, message: "Info request posted." };
}

/** Creates the internal CLOUDP tracking ticket for a triaged HELP ticket, prefilled from the triage. */
export async function linkCloudpD(jobId: string): Promise<{ ok: boolean; message: string }> {
  const state = await loadState();
  const job = state.oncall.jobs[jobId];
  if (!job || job.kind !== "help-triage" || !job.triage) return { ok: false, message: "Triage the HELP ticket first." };
  if (job.cloudpD) return { ok: true, message: `${job.cloudpD.key} already tracks this ticket.` };
  const item = state.oncall.help.items[job.target];
  const created = await createTicket({
    project: ONCALL.cloudpDProject,
    type: ONCALL.cloudpDIssueType,
    summary: `${job.target}: ${item?.summary ?? job.title}`.slice(0, 250),
    description: [
      `Internal tracking ticket for ${job.target} (${new URL(`/browse/${job.target}`, JIRA_BASE).toString()}), created from the on-call triage.`,
      "",
      `Triage summary: ${job.triage.summary}`,
      "",
      "Analysis:",
      job.triage.analysis.slice(0, 20000),
      "",
      `Recommended next steps:\n${job.triage.nextActions.map((a) => `- ${a}`).join("\n") || "(none)"}`,
    ].join("\n"),
  });
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.cloudpD = { key: created.key, url: created.url, at: new Date().toISOString() };
  });
  await logActivity(`Linked ${job.target} to tracking ticket ${created.key}`);
  return { ok: true, message: `Created ${created.key} to track ${job.target}.` };
}

/** Analysis text without its trailing JSON verdict block. */
export function stripVerdict(text: string): string {
  return text.replace(/```json[\s\S]*?```\s*$/, "").trim();
}

/** Branch for a security fix (no Jira key): security/<advisory or rule>. */
function securityBranch(rule: string): string {
  const slug = rule.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `security/${slug || "alert"}`;
}

/** Start fix from a security analysis: Implementer (or Plan first) in a worktree on security/<id>. */
export async function startSecurityFix(paseo: PaseoApi, jobId: string, mode: "implement" | "plan"): Promise<{ ok: boolean; message: string; agentId?: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  const v = job?.verdict;
  if (!job || job.kind !== "security-analysis" || !v) return { ok: false, message: "Analyze this alert first." };
  if (job.fix) return { ok: false, message: "A fix is already in progress.", agentId: job.fix.agentId };
  if (v.action !== "fix") return { ok: false, message: "The analysis did not recommend a fix." };
  if (!v.repo) return { ok: false, message: "The analysis could not tell which repo to fix." };
  if (!worktreesAllowed(v.repo)) return { ok: false, message: `${v.repo} is excluded from worktrees.` };
  const profile = await findProfile(paseo, profileName(mode === "plan" ? "planner" : "implementer"));
  if (!profile) return { ok: false, message: `No agent profile named "${profileName(mode === "plan" ? "planner" : "implementer")}".` };

  const rule = job.target.split(":").slice(1).join(":") || job.target;
  const branch = securityBranch(rule);
  const row = (section("Security alerts")?.tables[0]?.rows ?? []).find((x) => `${x.Repo?.text}:${x.Rule?.text}` === job.target);
  const root = await addRepoToPaseo(paseo, v.repo);
  const { workspace } = await ticketWorktree(paseo, root, branch, `${branch}: security fix`);
  const plan = mode === "plan"
    ? `\n\nPlan first: investigate, write the plan (approach, steps, files, tests, risks) and the decisions you need from the user, then end your turn and wait for their OK. Do not edit files before they confirm.`
    : "";
  const prompt = `Fix this security alert. You are on branch \`${branch}\` in a fresh worktree off the default branch; keep that branch name.

Alert: ${rule} in ${v.repo}${row?.Rule?.url ? ` (${row.Rule.url})` : ""}${v.alert ? ` · ${v.alert.type} alert #${v.alert.number}` : ""}
Severity: ${row?.Severity?.text ?? "unknown"}
Summary: ${v.summary}
Fix to make: ${v.fix || "(see the analysis)"}
Risk: ${v.risk}

The on-call analysis:
${stripVerdict(job.text ?? "").slice(0, 12000)}
${plan}

Make the smallest change that resolves the alert (for a dependency, update the lockfile with the package manager rather than editing it by hand; bump the direct parent if the vulnerable package is transitive and pinned). Run the build and focused tests. When the automated review passes, open the PR as a draft following the repository's conventions and PR template; mention the advisory and the alert in the description. No Jira key is needed for this fix.`;
  const agent = await workspace.agents.create({
    config: agentConfigFromProfile(profile),
    title: `${branch}${mode === "plan" ? " (plan first)" : ""}`.slice(0, 60),
    prompt,
    labels: { role: "implementer", ticket: branch },
    metadata: { [META]: { role: "implementer", stage: "implementing", rounds: 0, ticket: branch, ...(mode === "plan" ? { alwaysReview: true } : {}) } },
  });
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.fix = { agentId: agent.id, branch, at: new Date().toISOString() };
  });
  await logActivity(`Started a security fix for ${rule} in ${v.repo} on branch ${branch}`);
  return { ok: true, message: `${mode === "plan" ? "Plan-first agent" : "Implementer"} started on branch ${branch}.`, agentId: agent.id };
}

/** Dismiss a Dependabot / code-scanning alert on GitHub with the analysis' reason, after checking it is still open. */
export async function dismissSecurityAlert(jobId: string, comment: string): Promise<{ ok: boolean; message: string }> {
  const job = (await loadState()).oncall.jobs[jobId];
  const v = job?.verdict;
  if (!job || !v?.alert || !v.repo) return { ok: false, message: "The analysis did not identify the alert on GitHub." };
  if (!v.dismissReason) return { ok: false, message: "The analysis gave no valid dismiss reason." };
  if (!comment.trim()) return { ok: false, message: "Add a short comment explaining the dismissal." };
  const path = `repos/${v.repo}/${v.alert.type === "dependabot" ? "dependabot" : "code-scanning"}/alerts/${v.alert.number}`;
  const current = JSON.parse(await run("gh", ["api", path])) as { state?: string; html_url?: string; security_advisory?: { ghsa_id?: string }; rule?: { id?: string } };
  if (current.state !== "open") return { ok: false, message: `The alert is already ${current.state ?? "closed"}.` };
  // Guard against the agent pointing at the wrong alert.
  const rule = job.target.split(":").slice(1).join(":");
  const id = current.security_advisory?.ghsa_id ?? current.rule?.id ?? "";
  if (rule && id && !id.toLowerCase().includes(rule.toLowerCase()) && !rule.toLowerCase().includes(id.toLowerCase())) {
    return { ok: false, message: `Alert #${v.alert.number} is ${id}, not ${rule}; not dismissing.` };
  }
  const body = JSON.stringify({ state: "dismissed", dismissed_reason: v.dismissReason, dismissed_comment: comment.trim().slice(0, 280) });
  await runWithStdin("gh", ["api", "-X", "PATCH", path, "--input", "-"], body);
  const url = current.html_url ?? `https://github.com/${v.repo}/security`;
  await updateState((s) => {
    const j = s.oncall.jobs[jobId];
    if (j) j.dismissed = { at: new Date().toISOString(), url };
  });
  await logActivity(`Dismissed ${v.alert.type} alert #${v.alert.number} (${rule}) in ${v.repo}: ${v.dismissReason}`);
  return { ok: true, message: `Dismissed alert #${v.alert.number} as "${v.dismissReason}".` };
}

/** Approve and merge one low-risk bot PR after re-checking it live. */
export async function approveAndMerge(url: string): Promise<{ ok: boolean; message: string }> {
  const row = botPrRows().find((r) => r.url === url);
  if (!row || !isSafeBotPr(row)) return { ok: false, message: "Only bot PRs bucketed safe/easy with passing CI can be merged here." };
  const current = await prStatus({ url });
  if (!current || current.state !== "OPEN") return { ok: false, message: "The PR is no longer open." };
  if (current.isDraft) return { ok: false, message: "The PR is a draft." };
  if (current.ci !== "SUCCESS") return { ok: false, message: `CI is ${current.ci.toLowerCase()} now; not merging.` };
  const view = JSON.parse(await run("gh", ["pr", "view", url, "--json", "mergeable,reviewDecision"])) as { mergeable: string; reviewDecision: string };
  if (view.mergeable === "CONFLICTING") return { ok: false, message: "The PR has conflicts." };

  const me = await viewerLoginCached();
  const before = await prReviewStatus(url, me);
  if (view.reviewDecision !== "APPROVED" && !before?.approvedByMe) {
    await run("gh", ["pr", "review", url, "--approve", "--body", "Approved during on-call (low-risk dependency update, CI green)."]);
  }
  // Your approval may not be enough (e.g. CODEOWNERS require Docs Cloud Team for docs changes).
  const after = await prReviewStatus(url, me);
  if (after) {
    const review = botPrReview(after);
    live.prs.set(url, { state: after.state, ci: CI_LABEL[after.ci] ?? after.ci, review });
    if (review.needsOthers) {
      const auto = after.autoMerge ? true : (await tryRun("gh", ["pr", "merge", url, "--squash", "--auto"])) !== null;
      if (auto) live.prs.set(url, { state: after.state, ci: CI_LABEL[after.ci] ?? after.ci, review: { ...review, autoMerge: true, label: `${review.label?.replace(/ · auto-merge on$/, "")} · auto-merge on` } });
      await logActivity(`Approved ${row.label}; it needs review from ${review.waitingOn.join(", ") || "another reviewer"}${auto ? " (auto-merge enabled)" : ""}`);
      return {
        ok: false,
        message: `${row.label}: approved, but it needs review from ${review.waitingOn.join(", ") || "another reviewer"} before it can merge.${auto ? " Auto-merge is on, so it merges once they approve." : ""}`,
      };
    }
  }
  let merged: string | null = null;
  let lastError = "";
  for (const method of ["--squash", "--merge", "--rebase"]) {
    try {
      await run("gh", ["pr", "merge", url, method]);
      merged = method.slice(2);
      break;
    } catch (error) {
      lastError = (error as Error).message;
      if (/required status|review|protected|policy|not mergeable|queue/i.test(lastError)) {
        // Branch protection still pending: enable auto-merge instead.
        if ((await tryRun("gh", ["pr", "merge", url, method, "--auto"])) !== null) {
          merged = `${method.slice(2)} (auto-merge enabled)`;
          break;
        }
      }
    }
  }
  if (!merged) return { ok: false, message: `Approved, but merging failed: ${lastError.slice(0, 200)}` };
  await updateState((s) => {
    const id = `pr:${url}`;
    const j = s.oncall.jobs[id];
    const merge = { at: new Date().toISOString(), message: merged! };
    if (j) j.merged = merge;
    else s.oncall.jobs[id] = { id, kind: "botpr-analysis", target: url, title: row.label, state: "done", startedAt: merge.at, merged: merge };
  });
  await logActivity(`Approved and merged ${row.label}: ${row.title} (${merged})`);
  return { ok: true, message: `${row.label}: approved and merged (${merged}).` };
}

export async function approveAndMergeAllSafe(): Promise<{ ok: boolean; message: string }> {
  const jobs = (await loadState()).oncall.jobs;
  const safe = botPrRows().filter((r) => isSafeBotPr(r) && !jobs[`pr:${r.url}`]?.merged);
  if (!safe.length) return { ok: false, message: "No safe bot PRs with passing CI right now." };
  const results: string[] = [];
  let okCount = 0;
  for (const row of safe) {
    const result = await approveAndMerge(row.url).catch((e) => ({ ok: false, message: (e as Error).message }));
    if (result.ok) okCount += 1;
    else results.push(`${row.label}: ${result.message}`);
  }
  return { ok: okCount > 0, message: `Merged ${okCount} of ${safe.length}.${results.length ? ` ${results.join(" · ")}` : ""}` };
}

export async function toggleDuty(index: string, done: boolean): Promise<{ ok: boolean; message: string }> {
  const week = mondayOf(new Date());
  await updateState((s) => {
    s.oncall.duties[week] = { ...(s.oncall.duties[week] ?? {}), [index]: done };
  });
  return { ok: true, message: done ? "Done" : "Not done" };
}

export async function draftWeeklySummary(paseo: PaseoApi): Promise<{ ok: boolean; message: string }> {
  const state = await loadState();
  const week = mondayOf(new Date());
  const since = new Date(`${week}T00:00:00`).getTime();
  const activity = state.oncall.activity.filter((a) => new Date(a.at).getTime() >= since).map((a) => `${a.at.slice(0, 10)} ${a.text}`);
  const items = Object.values(state.oncall.help.items).filter((i) => i.active);
  const queue = [
    ...items.map((i) => {
      const t = state.oncall.jobs[`help:${i.key}`]?.triage;
      return `- ${i.key} (${i.status}, ${i.priority}, assignee ${i.assignee ?? "none"}): ${i.summary}${t ? ` — waiting on ${t.waitingOn}; ${t.summary}` : ""}`;
    }),
    `- Dashboard "Start here": ${section("Start here")?.summary ?? "unknown"}`,
  ].join("\n");
  await launchJob(paseo, { id: `weekly:${week}`, kind: "weekly-summary", target: week, title: `Weekly summary ${week}`, prompt: weeklySummaryPrompt({ week, activity, queue }) });
  return { ok: true, message: "Drafting the weekly summary…" };
}
