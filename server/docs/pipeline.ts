import type { PaseoApi } from "@getpaseo/client";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { META } from "../config";
import { run, tryRun } from "../exec";
import { runTurn, runTurnJson } from "../agent-turn";
import { getTicket, myself } from "../jira";
import { notify } from "../notify";
import { agentConfigFromProfile, findProfile } from "../profiles";
import { profileName, settings, writingDir } from "../settings";
import { loadState, updateState, type DocEntry, type DocFinding, type DocLength, type DocRound, type DocSeverity, type DocType } from "../state";
import { gitCommit, guidePrompt, rulesDir, slugify, templateFor, wordCount } from "./files";
import { briefMarkdown, draftPrompt, fixPrompt, gatherPrompt, selfReviewPrompt } from "./prompts";
import { runVale, type ValeAlert } from "./vale";

const GATHER_TIMEOUT_MS = 20 * 60 * 1000;
const DRAFT_TIMEOUT_MS = 25 * 60 * 1000;
const REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const FIX_TIMEOUT_MS = 20 * 60 * 1000;

export type DocRole = "researcher" | "writer" | "reviewer";

/** Agent metadata for docs agents; the permission hook reads it. */
export interface DocAgentMeta {
  role: "docs";
  doc: string;
  docRole: DocRole;
  dir: string;
}

function log(slug: string, step: string): void {
  console.log(`[docs] ${slug}: ${step}`);
}

class Stale extends Error {}

async function patchDoc(slug: string, patch: Partial<DocEntry> | ((d: DocEntry) => void)): Promise<void> {
  await updateState((s) => {
    const d = s.docs[slug];
    if (!d) return;
    if (typeof patch === "function") patch(d);
    else Object.assign(d, patch);
    d.updatedAt = new Date().toISOString();
  });
}

/** Throws Stale when the user stopped or restarted the doc since this run began. */
async function ensureCurrent(slug: string, runId: string): Promise<DocEntry> {
  const doc = (await loadState()).docs[slug];
  if (!doc || doc.runId !== runId || doc.stage === "stopped") throw new Stale();
  return doc;
}

async function progress(slug: string, runId: string, stage: DocEntry["stage"], detail: string): Promise<void> {
  await ensureCurrent(slug, runId);
  log(slug, detail);
  await patchDoc(slug, { stage, detail, error: undefined });
}

async function createAgent(paseo: PaseoApi, doc: DocEntry, docRole: DocRole, title: string): Promise<string> {
  const role = docRole === "writer" ? "writer" : docRole === "researcher" ? "researcher" : "reviewer";
  const name = profileName(role);
  const profile = await findProfile(paseo, name);
  if (!profile) throw new Error(`No agent profile named "${name}" (Settings → Agent profiles).`);
  const meta: DocAgentMeta = { role: "docs", doc: doc.slug, docRole, dir: doc.dir };
  const agent = await paseo.agents.create({
    config: agentConfigFromProfile(profile),
    title: title.slice(0, 60),
    cwd: doc.dir,
    labels: { role: `docs-${docRole}` },
    metadata: { [META]: JSON.parse(JSON.stringify(meta)) },
    background: true,
  });
  return agent.id;
}

async function archive(paseo: PaseoApi, agentId: string | undefined): Promise<void> {
  if (agentId) await paseo.agents.ref(agentId).archive().catch(() => undefined);
}

async function authorLine(): Promise<string> {
  let name = settings().docs.authorName.trim();
  if (!name) name = (await myself().catch(() => null))?.displayName ?? "";
  if (!name) name = (await tryRun("git", ["config", "--global", "user.name"]))?.trim() ?? "";
  return `Written by ${name || "the author"} (with AI assistance for drafting).`;
}

/** Jira tickets are fetched with the user's token, since agents can't reach Jira themselves. */
async function prefetchSources(sources: string[]): Promise<string> {
  const parts: string[] = [];
  for (const source of sources) {
    const key = /(?:browse\/|^)([A-Z][A-Z0-9]+-\d+)\b/.exec(source.trim())?.[1];
    if (!key) continue;
    const ticket = await getTicket(key).catch(() => null);
    if (!ticket) continue;
    parts.push(
      [
        `### Jira ${ticket.key}: ${ticket.summary} (${ticket.url})`,
        `Type: ${ticket.type} · Status: ${ticket.status} · Components: ${ticket.components.join(", ") || "none"}`,
        "",
        ticket.description.slice(0, 12_000) || "(no description)",
        ...(ticket.comments.length
          ? ["", "Comments:", ...ticket.comments.slice(-15).map((c) => `- ${c.author} (${c.created.slice(0, 10)}): ${c.body.slice(0, 1500)}`)]
          : []),
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

function unfence(text: string): string {
  const block = /```(?:markdown|md)?\s*\n([\s\S]*?)```\s*$/.exec(text.trim()) ?? /```(?:markdown|md)\s*\n([\s\S]*?)```/.exec(text);
  return (block ? block[1] : text).trim() + "\n";
}

function findingId(rule: string, quote: string): string {
  return createHash("sha1").update(`${rule}\0${quote.replace(/\s+/g, " ").trim().toLowerCase()}`).digest("hex").slice(0, 12);
}

const SEVERITIES: DocSeverity[] = ["blocker", "high", "medium", "low"];
const RULES = ["cuts", "framing", "omissions", "craft", "ai-tells", "claims", "structure"];

function parseFindings(raw: Record<string, unknown>): DocFinding[] {
  const list = Array.isArray(raw.findings) ? raw.findings : [];
  return list
    .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && typeof (f as Record<string, unknown>).quote === "string")
    .map((f) => {
      const rule = RULES.includes(String(f.rule)) ? String(f.rule) : "craft";
      const quote = String(f.quote).trim();
      return {
        id: findingId(rule, quote),
        source: "self-review" as const,
        rule,
        severity: SEVERITIES.includes(f.severity as DocSeverity) ? (f.severity as DocSeverity) : "medium",
        quote,
        issue: typeof f.issue === "string" ? f.issue : "",
        suggestion: typeof f.suggestion === "string" && f.suggestion.trim() ? f.suggestion : undefined,
      };
    });
}

/**
 * Auto-fix policy: Vale warnings/errors, Medium craft/AI-tell findings and structure are fixed by the
 * writer. Blocker/High findings and every unsupported claim go to the user. Low is dropped.
 */
function classify(findings: DocFinding[]): { autoFix: DocFinding[]; forYou: DocFinding[] } {
  const autoFix: DocFinding[] = [];
  const forYou: DocFinding[] = [];
  for (const f of findings) {
    if (f.rule === "claims" || f.severity === "blocker" || f.severity === "high") forYou.push(f);
    else if (f.severity === "medium" || f.rule === "structure") autoFix.push(f);
  }
  return { autoFix, forYou };
}

function valeFindings(alerts: ValeAlert[], authorLineText: string, draft: string): DocFinding[] {
  const lines = draft.split("\n");
  return alerts
    .filter((a) => a.severity !== "suggestion")
    .filter((a) => !(lines[a.line - 1] ?? "").includes(authorLineText.slice(0, 30)))
    .map((a) => ({
      // Keyed by the line's text (not its number) so the same alert is recognized after edits elsewhere.
      id: findingId(a.check, `${a.match}\0${(lines[a.line - 1] ?? "").trim()}`),
      source: "vale" as const,
      rule: a.check,
      severity: "medium" as const,
      quote: a.match,
      issue: a.message,
      line: a.line,
    }));
}

async function gather(paseo: PaseoApi, doc: DocEntry, runId: string): Promise<void> {
  await progress(doc.slug, runId, "gathering", doc.sources.length ? `Gathering ${doc.sources.length} source(s)` : "No sources given; noting open facts");
  const prefetched = await prefetchSources(doc.sources);
  const agentId = await createAgent(paseo, doc, "researcher", `Gather: ${doc.title}`);
  await patchDoc(doc.slug, (d) => (d.agents.researcher = agentId));
  try {
    const text = await runTurn(paseo, agentId, gatherPrompt(doc, prefetched), { timeoutMs: GATHER_TIMEOUT_MS, who: "The researcher" });
    await ensureCurrent(doc.slug, runId);
    if (!text.trim()) throw new Error("The researcher returned nothing.");
    await writeFile(join(doc.dir, "sources.md"), unfence(text));
    await gitCommit(doc.dir, "Gather sources");
  } finally {
    await archive(paseo, agentId);
  }
}

async function ensureWriter(paseo: PaseoApi, doc: DocEntry): Promise<string> {
  if (doc.agents.writer) {
    const snapshot = await paseo.agents.ref(doc.agents.writer).refresh().catch(() => null);
    if (snapshot) return doc.agents.writer;
  }
  const id = await createAgent(paseo, doc, "writer", `Write: ${doc.title}`);
  await patchDoc(doc.slug, (d) => (d.agents.writer = id));
  return id;
}

async function draft(paseo: PaseoApi, doc: DocEntry, runId: string): Promise<void> {
  await progress(doc.slug, runId, "drafting", "Writer drafting");
  const template = await templateFor(doc.type).catch((e) => {
    log(doc.slug, `template unavailable: ${(e as Error).message}`);
    return null;
  });
  if (template) await writeFile(join(doc.dir, "template.md"), template);
  const writer = await ensureWriter(paseo, doc);
  const reply = await runTurn(paseo, writer, draftPrompt(doc, { rulesDir: await rulesDir(), hasTemplate: !!template, authorLine: await authorLine() }), {
    timeoutMs: DRAFT_TIMEOUT_MS,
    who: "The writer",
  });
  await ensureCurrent(doc.slug, runId);
  if (!existsSync(join(doc.dir, "draft.md"))) throw new Error(`The writer did not create draft.md. It said: ${reply.slice(0, 300)}`);
  const words = wordCount(await readFile(join(doc.dir, "draft.md"), "utf8"));
  await patchDoc(doc.slug, { words });
  await gitCommit(doc.dir, "First draft");
}

/** One review round: Vale + self-review, then the writer fixes the auto-fixable findings. Returns false when clean. */
async function reviewRound(paseo: PaseoApi, doc: DocEntry, runId: string, n: number, limit: number): Promise<boolean> {
  const draftPath = join(doc.dir, "draft.md");
  const label = `Round ${n}/${limit}`;
  await progress(doc.slug, runId, "reviewing", `${label}: Vale and self-review`);
  const text = await readFile(draftPath, "utf8");
  const author = await authorLine();
  const vale = valeFindings(await runVale(draftPath), author, text);

  const reviewer = await createAgent(paseo, doc, "reviewer", `Self-review ${n}: ${doc.title}`);
  await patchDoc(doc.slug, (d) => (d.agents.reviewers = [...(d.agents.reviewers ?? []), reviewer]));
  let review: Record<string, unknown>;
  try {
    const dismissed = (await loadState()).docs[doc.slug]?.forYouHistory?.filter((f) => doc.dismissed.includes(f.id)) ?? [];
    review = await runTurnJson(
      paseo,
      reviewer,
      selfReviewPrompt(await guidePrompt(/self-review/i), { rulesDir: await rulesDir(), dismissed, round: n }),
      "findings",
      { timeoutMs: REVIEW_TIMEOUT_MS, who: "The self-reviewer" },
    );
  } finally {
    await archive(paseo, reviewer);
  }
  const current = await ensureCurrent(doc.slug, runId);
  const selfFindings = parseFindings(review).filter((f) => !current.dismissed.includes(f.id));
  const { autoFix, forYou } = classify(selfFindings);
  // Vale alerts the writer was already asked to fix and left as they were (false positives such as
  // product names) are not sent again.
  const declined = new Set(current.valeDeclined ?? []);
  const previousVale = new Set(current.valeSent ?? []);
  for (const v of vale) if (previousVale.has(v.id)) declined.add(v.id);
  const valeToFix = vale.filter((v) => !declined.has(v.id));
  const fixItems = [...valeToFix, ...autoFix];
  await mkdir(join(doc.dir, "reviews"), { recursive: true });
  await writeFile(
    join(doc.dir, "reviews", `round-${n}.json`),
    JSON.stringify({ round: n, at: new Date().toISOString(), summary: review.summary ?? "", vale, findings: selfFindings }, null, 2),
  );
  const round: DocRound = {
    n,
    at: new Date().toISOString(),
    valeAlerts: valeToFix.length,
    findings: selfFindings.length,
    autoFixed: 0,
    forYou: forYou.length,
    words: wordCount(text),
  };
  await patchDoc(doc.slug, (d) => {
    d.valeDeclined = [...declined];
    d.valeSent = valeToFix.map((v) => v.id);
    d.forYou = forYou;
    d.forYouHistory = mergeHistory(d.forYouHistory ?? [], forYou);
    d.rounds = [...d.rounds.filter((r) => r.n !== n), round];
    d.words = round.words;
  });

  if (fixItems.length === 0) {
    round.commit = await gitCommit(doc.dir, `Round ${n}: review (clean)`);
    await patchDoc(doc.slug, (d) => (d.rounds = [...d.rounds.filter((r) => r.n !== n), round]));
    return false;
  }

  await progress(doc.slug, runId, "fixing", `${label}: writer fixing ${fixItems.length} item(s)`);
  const writer = await ensureWriter(paseo, current);
  const fixLog = await runTurn(paseo, writer, fixPrompt(fixItems, n), { timeoutMs: FIX_TIMEOUT_MS, who: "The writer" });
  await ensureCurrent(doc.slug, runId);
  const after = await readFile(draftPath, "utf8");
  round.autoFixed = fixItems.length;
  round.fixLog = fixLog.slice(0, 6000);
  round.words = wordCount(after);
  round.commit = await gitCommit(doc.dir, `Round ${n}: fix ${fixItems.length} item(s)`);
  await patchDoc(doc.slug, (d) => {
    d.rounds = [...d.rounds.filter((r) => r.n !== n), round];
    d.words = round.words;
  });
  return true;
}

function mergeHistory(history: DocFinding[], add: DocFinding[]): DocFinding[] {
  const byId = new Map(history.map((f) => [f.id, f]));
  for (const f of add) byId.set(f.id, f);
  return [...byId.values()].slice(-200);
}

type From = "gather" | "draft" | "review";

async function runPipeline(paseo: PaseoApi, slug: string, runId: string, from: From): Promise<void> {
  try {
    let doc = await ensureCurrent(slug, runId);
    if (from === "gather") {
      await gather(paseo, doc, runId);
      from = "draft";
    }
    doc = await ensureCurrent(slug, runId);
    if (from === "draft") await draft(paseo, doc, runId);
    doc = await ensureCurrent(slug, runId);
    const start = doc.rounds.length;
    const limit = start + doc.maxRounds;
    for (let n = start + 1; n <= limit; n += 1) {
      doc = await ensureCurrent(slug, runId);
      const changed = await reviewRound(paseo, doc, runId, n, limit);
      if (!changed) break;
    }
    doc = await ensureCurrent(slug, runId);
    const forYou = doc.forYou.length;
    await patchDoc(slug, {
      stage: "ready",
      detail: forYou ? `${forYou} item(s) need you` : "No open items",
      error: undefined,
    });
    await archive(paseo, doc.agents.writer);
    log(slug, "ready");
    await notify("Doc ready for you", `${doc.title}: ${forYou ? `${forYou} item(s) need you` : "no open items"}`, `docs:${slug}:${runId}`);
  } catch (error) {
    if (error instanceof Stale) {
      log(slug, "stopped (stale run)");
      return;
    }
    const message = (error as Error).message;
    console.error(`[docs] ${slug}: failed:`, message);
    const doc = (await loadState()).docs[slug];
    if (doc?.runId === runId) await patchDoc(slug, { stage: "failed", error: message.slice(0, 500) });
  }
}

export interface NewDocInput {
  title: string;
  type: DocType;
  audience: string;
  length: DocLength;
  thinking: string;
  sources: string[];
  existingDoc?: string;
}

export async function createDoc(paseo: PaseoApi, input: NewDocInput): Promise<{ ok: boolean; message: string; slug?: string }> {
  if (!input.title.trim()) return { ok: false, message: "Give the doc a title." };
  if (!input.thinking.trim() && input.sources.length === 0) return { ok: false, message: "Add your thinking or at least one source." };
  const base = slugify(input.title);
  const state = await loadState();
  let slug = base;
  for (let i = 2; state.docs[slug] || existsSync(join(writingDir(), slug)); i += 1) slug = `${base}-${i}`;
  const dir = join(writingDir(), slug);
  const now = new Date().toISOString();
  const runId = randomUUID();
  const doc: DocEntry = {
    slug,
    title: input.title.trim(),
    type: input.type,
    audience: input.audience.trim(),
    length: input.length,
    thinking: input.thinking,
    sources: input.sources.map((s) => s.trim()).filter(Boolean),
    existingDoc: input.existingDoc?.trim() || undefined,
    dir,
    createdAt: now,
    updatedAt: now,
    stage: "gathering",
    detail: "Starting",
    maxRounds: settings().docs.maxRounds,
    agents: {},
    rounds: [],
    forYou: [],
    dismissed: [],
    runId,
  };
  await mkdir(dir, { recursive: true });
  await run("git", ["init", "-q"], dir);
  await writeFile(join(dir, "brief.md"), briefMarkdown(doc));
  await gitCommit(dir, "Brief");
  await updateState((s) => {
    s.docs[slug] = doc;
  });
  log(slug, "created");
  void runPipeline(paseo, slug, runId, "gather");
  return { ok: true, message: "Started: gathering sources, then drafting.", slug };
}

/** Restart after a failure or stop: continues from the first missing step, or runs more review rounds. */
export async function resumeDoc(paseo: PaseoApi, slug: string): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return { ok: false, message: "Unknown doc." };
  if (["gathering", "drafting", "reviewing", "fixing"].includes(doc.stage)) {
    // A run lost to a plugin reload looks busy forever; allow a restart after a while.
    const idleMs = Date.now() - new Date(doc.updatedAt).getTime();
    if (idleMs < DRAFT_TIMEOUT_MS) return { ok: false, message: "Already running." };
  }
  const from: From = !existsSync(join(doc.dir, "sources.md")) ? "gather" : !existsSync(join(doc.dir, "draft.md")) ? "draft" : "review";
  const runId = randomUUID();
  await patchDoc(slug, { runId, stage: from === "gather" ? "gathering" : from === "draft" ? "drafting" : "reviewing", detail: "Restarting", error: undefined, maxRounds: settings().docs.maxRounds });
  void runPipeline(paseo, slug, runId, from);
  return { ok: true, message: from === "review" ? `Running up to ${settings().docs.maxRounds} more review round(s).` : `Restarting from ${from === "gather" ? "gathering" : "drafting"}.` };
}

export async function stopDoc(paseo: PaseoApi, slug: string): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return { ok: false, message: "Unknown doc." };
  await patchDoc(slug, { stage: "stopped", detail: "Stopped by you", runId: randomUUID() });
  // Archiving ends the agents' turns; the pipeline notices the new runId and stops.
  await Promise.all([doc.agents.researcher, doc.agents.writer, ...(doc.agents.reviewers ?? []).slice(-1)].map((id) => archive(paseo, id)));
  return { ok: true, message: "Stopped." };
}

export async function setDocHidden(slug: string, hidden: boolean): Promise<{ ok: boolean; message: string }> {
  await patchDoc(slug, { hiddenAt: hidden ? new Date().toISOString() : undefined });
  return { ok: true, message: hidden ? "Hidden." : "Shown." };
}

export async function dismissFinding(slug: string, id: string): Promise<{ ok: boolean; message: string }> {
  await patchDoc(slug, (d) => {
    if (!d.dismissed.includes(id)) d.dismissed.push(id);
    d.forYou = d.forYou.filter((f) => f.id !== id);
  });
  return { ok: true, message: "Dismissed; future rounds skip it." };
}

export async function readDraft(slug: string): Promise<string | null> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return null;
  return readFile(join(doc.dir, "draft.md"), "utf8").catch(() => null);
}
