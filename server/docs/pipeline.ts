import type { PaseoApi } from "@getpaseo/client";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { META } from "../config";
import { workspaceForDir } from "../home-workspace";
import { run, tryRun } from "../exec";
import { runTurn, runTurnJson } from "../agent-turn";
import { getTicket, myself } from "../jira";
import { notify } from "../notify";
import { agentConfigFromProfile, findProfile } from "../profiles";
import { profileName, settings, writingDir } from "../settings";
import { loadState, updateState, type DocEntry, type DocFinding, type DocJob, type DocLength, type DocRound, type DocSeverity, type DocType } from "../state";
import { gitCommit, guidePrompt, rulesDir, slugify, templateFor, wordCount, writingGuidePath } from "./files";
import { briefMarkdown, commentsPrompt, importPrompt, publishPrompt, pullPrompt, draftPrompt, fixPrompt, gatherPrompt, personasPrompt, perspectivePrompt, revisePrompt, selfReviewPrompt, synthesisPrompt } from "./prompts";
import { runVale, type ValeAlert } from "./vale";

const GATHER_TIMEOUT_MS = 20 * 60 * 1000;
const DRAFT_TIMEOUT_MS = 25 * 60 * 1000;
const REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const FIX_TIMEOUT_MS = 20 * 60 * 1000;
const PERSPECTIVE_TIMEOUT_MS = 15 * 60 * 1000;
const REVISE_TIMEOUT_MS = 15 * 60 * 1000;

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

/** What draft.md was when its changes were last suggested to the Google Doc. */
const LAST_SUGGESTED = "last-suggested.md";

/** Record the current draft as already suggested, so later runs only push what changed since. */
async function markSuggested(dir: string): Promise<void> {
  const text = await readFile(join(dir, "draft.md"), "utf8").catch(() => null);
  if (text !== null) await writeFile(join(dir, LAST_SUGGESTED), text);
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
  // One workspace per doc (its folder), shared by all of the doc's agents.
  const workspaceId = await workspaceForDir(paseo, `doc:${doc.slug}`, doc.dir, `Doc: ${doc.title}`.slice(0, 80));
  const agent = await paseo.workspaces.ref(workspaceId).agents.create({
    config: agentConfigFromProfile(profile),
    title: title.slice(0, 60),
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
  const reply = await runTurn(paseo, writer, draftPrompt(doc, { rulesDir: await rulesDir(), guidePath: await writingGuidePath(), hasTemplate: !!template, authorLine: await authorLine() }), {
    timeoutMs: DRAFT_TIMEOUT_MS,
    who: "The writer",
  });
  await ensureCurrent(doc.slug, runId);
  if (!existsSync(join(doc.dir, "draft.md"))) throw new Error(`The writer did not create draft.md. It said: ${reply.slice(0, 300)}`);
  const words = wordCount(await readFile(join(doc.dir, "draft.md"), "utf8"));
  await patchDoc(doc.slug, { words });
  await gitCommit(doc.dir, "First draft");
}

/**
 * Pick up an existing Google Doc: its current content becomes draft.md, so the review loop improves
 * the doc the author already has instead of writing a new one. Returns false when the doc is empty;
 * then it stays a publish target and the writer drafts from scratch.
 */
async function importExistingDoc(paseo: PaseoApi, doc: DocEntry, runId: string): Promise<boolean> {
  const docId = googleDocId(doc.existingDoc);
  if (!docId) return false;
  await progress(doc.slug, runId, "drafting", "Picking up the existing Google Doc");
  const writer = await ensureWriter(paseo, doc);
  await runTurn(paseo, writer, importPrompt({ docId }), { timeoutMs: GOOGLE_TIMEOUT_MS, who: "The writer" });
  await ensureCurrent(doc.slug, runId);
  const path = join(doc.dir, "draft.md");
  const text = existsSync(path) ? await readFile(path, "utf8") : "";
  if (wordCount(text) < 5) {
    await rm(path, { force: true });
    log(doc.slug, "existing doc is empty; drafting from scratch");
    return false;
  }
  const words = wordCount(text);
  await writeFile(join(doc.dir, LAST_SUGGESTED), text);
  await patchDoc(doc.slug, {
    words,
    // The doc is now the doc's own source and its publish target: later updates are suggestions.
    google: { docId, url: `https://docs.google.com/document/d/${docId}/edit`, publishedAt: new Date().toISOString(), imported: true },
  });
  await gitCommit(doc.dir, "Picked up the existing Google Doc");
  return true;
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

function headingsOf(markdown: string): string[] {
  return [...markdown.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1].trim());
}

/** Reviewer personas read the draft independently in parallel; a synthesis agent reports what they share. */
async function perspectives(paseo: PaseoApi, doc: DocEntry, runId: string): Promise<void> {
  await progress(doc.slug, runId, "perspectives", "Choosing reader perspectives");
  await patchDoc(doc.slug, { perspectives: { state: "running", at: new Date().toISOString(), personas: [] } });
  const subAgentReview = await guidePrompt(/sub-agent review/i);
  const timeout = { timeoutMs: PERSPECTIVE_TIMEOUT_MS, who: "A perspectives reviewer" };
  const used: string[] = [];
  try {
    const picker = await createAgent(paseo, doc, "reviewer", `Perspectives: ${doc.title}`);
    used.push(picker);
    const raw = await runTurnJson(paseo, picker, personasPrompt(subAgentReview), "personas", timeout);
    const personas = (Array.isArray(raw.personas) ? raw.personas : [])
      .filter((p): p is { name: string; who: string } => !!p && typeof p.name === "string" && typeof p.who === "string")
      .slice(0, 6);
    if (personas.length < 2) throw new Error("Could not choose reader perspectives.");
    await ensureCurrent(doc.slug, runId);
    await patchDoc(doc.slug, (d) => (d.perspectives = { state: "running", at: new Date().toISOString(), personas }));
    await progress(doc.slug, runId, "perspectives", `${personas.length} readers reviewing: ${personas.map((p) => p.name).join(", ")}`);

    const reviews = await Promise.all(
      personas.map(async (persona) => {
        const id = await createAgent(paseo, doc, "reviewer", `${persona.name} reads: ${doc.title}`);
        used.push(id);
        try {
          return { ...persona, text: await runTurn(paseo, id, perspectivePrompt(persona), timeout) };
        } catch (error) {
          return { ...persona, text: `(This reviewer failed: ${(error as Error).message})` };
        } finally {
          await archive(paseo, id);
        }
      }),
    );
    await ensureCurrent(doc.slug, runId);
    await progress(doc.slug, runId, "perspectives", "Synthesizing the readers' reviews");
    const draftText = await readFile(join(doc.dir, "draft.md"), "utf8");
    const synthesis = (await runTurn(paseo, picker, synthesisPrompt(reviews, headingsOf(draftText)), timeout)).trim();
    await ensureCurrent(doc.slug, runId);
    if (!synthesis) throw new Error("The synthesis came back empty.");
    await writeFile(
      join(doc.dir, "perspectives.md"),
      ["# Perspectives review", "", synthesis, "", "---", "", "# Individual reviews", "", ...reviews.map((r) => `## ${r.name}\n\n_${r.who}_\n\n${r.text.replace(/^## /gm, "### ")}\n`)].join("\n"),
    );
    await gitCommit(doc.dir, "Perspectives review");
    await patchDoc(doc.slug, (d) => (d.perspectives = { state: "done", at: new Date().toISOString(), personas, synthesis }));
  } catch (error) {
    if (error instanceof Stale) throw error;
    // The perspectives review is advisory: a failure doesn't block the doc.
    const message = (error as Error).message;
    log(doc.slug, `perspectives failed: ${message}`);
    await patchDoc(doc.slug, (d) => (d.perspectives = { state: "failed", at: new Date().toISOString(), personas: d.perspectives?.personas ?? [], error: message.slice(0, 300) }));
  } finally {
    await Promise.all(used.map((id) => archive(paseo, id)));
  }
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
    if (from === "draft") {
      const imported = doc.existingDoc ? await importExistingDoc(paseo, doc, runId) : false;
      if (!imported) await draft(paseo, doc, runId);
    }
    doc = await ensureCurrent(slug, runId);
    const start = doc.rounds.length;
    const limit = start + doc.maxRounds;
    for (let n = start + 1; n <= limit; n += 1) {
      doc = await ensureCurrent(slug, runId);
      const changed = await reviewRound(paseo, doc, runId, n, limit);
      if (!changed) break;
    }
    doc = await ensureCurrent(slug, runId);
    await perspectives(paseo, doc, runId);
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
    void drainQueue(paseo, slug);
  } catch (error) {
    if (error instanceof Stale) {
      log(slug, "stopped (stale run)");
      return;
    }
    const message = (error as Error).message;
    console.error(`[docs] ${slug}: failed:`, message);
    const doc = (await loadState()).docs[slug];
    if (doc?.runId === runId) {
      await patchDoc(slug, { stage: "failed", error: message.slice(0, 500) });
      void drainQueue(paseo, slug);
    }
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
  const existingDoc = input.existingDoc?.trim() || undefined;
  if (existingDoc && !googleDocId(existingDoc)) return { ok: false, message: "That doesn't look like a Google Doc link or ID." };
  if (!input.thinking.trim() && input.sources.length === 0 && !existingDoc) return { ok: false, message: "Add your thinking or at least one source." };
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
    existingDoc,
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
  if (BUSY.includes(doc.stage)) {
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
  await patchDoc(slug, (d) => {
    d.stage = "stopped";
    d.detail = "Stopped by you";
    d.runId = randomUUID();
    // Stopping also drops what was waiting behind the current step.
    for (const r of d.revisions ?? []) if (r.state === "queued") Object.assign(r, { state: "skipped", reply: "Stopped by you." });
    d.queue = [];
  });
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

const BUSY: DocEntry["stage"][] = ["gathering", "drafting", "reviewing", "fixing", "perspectives", "revising", "publishing", "pulling", "commenting"];

/** Pull the doc's current accepted text into draft.md (picking up the author's own edits). */
async function pullIntoDraft(paseo: PaseoApi, doc: DocEntry, writer: string): Promise<void> {
  await runTurn(paseo, writer, pullPrompt({ docId: doc.google!.docId }), { timeoutMs: GOOGLE_TIMEOUT_MS, who: "The writer" });
  const text = await readFile(join(doc.dir, "draft.md"), "utf8");
  await writeFile(join(doc.dir, LAST_SUGGESTED), text);
  await patchDoc(doc.slug, { words: wordCount(text) });
}

/** True when a doc is mid-step and recently active (a step lost to a plugin reload goes stale). */
export function isBusy(doc: DocEntry, staleMs = DRAFT_TIMEOUT_MS): boolean {
  return BUSY.includes(doc.stage) && Date.now() - new Date(doc.updatedAt).getTime() < staleMs;
}

/** What stops a revise request from being accepted (now or when its turn comes), or null. */
function reviseProblem(doc: DocEntry, input: { instruction: string; findingId?: string }): string | null {
  if (!existsSync(join(doc.dir, "draft.md"))) return "There is no draft yet.";
  if (input.findingId && !doc.forYou.some((f) => f.id === input.findingId)) return "That item is no longer open.";
  if (!input.findingId && !input.instruction.trim()) return "Tell the writer what you want.";
  return null;
}

/**
 * Fix it (for a For-you finding) or Ask the writer (free text). Runs in the background. While the doc is
 * busy the request is queued and runs, in order, when the current step finishes.
 */
export async function reviseDoc(
  paseo: PaseoApi,
  slug: string,
  input: { instruction: string; findingId?: string },
): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return { ok: false, message: "Unknown doc." };
  const problem = reviseProblem(doc, input);
  if (problem) return { ok: false, message: problem };
  if (!isBusy(doc) && !doc.queue?.length) return startRevise(paseo, slug, input);
  if (input.findingId && doc.revisions?.some((r) => r.findingId === input.findingId && (r.state === "queued" || r.state === "running"))) {
    return { ok: true, message: "Already queued or running." };
  }
  const finding = input.findingId ? doc.forYou.find((f) => f.id === input.findingId) : undefined;
  const at = new Date().toISOString();
  await patchDoc(slug, (d) => {
    d.queue = [...(d.queue ?? []), { at, kind: "revise", instruction: input.instruction, findingId: input.findingId }];
    d.revisions = [...(d.revisions ?? []), { at, instruction: input.instruction, findingId: input.findingId, quote: finding?.quote, state: "queued" as const }].slice(-50);
  });
  void drainQueue(paseo, slug);
  return { ok: true, message: queuedMessage(doc) };
}

function queuedMessage(doc: DocEntry): string {
  const ahead = (doc.queue?.length ?? 0) + 1;
  return ahead > 1 ? `Queued (${ahead} waiting); it runs when the current step finishes.` : "Queued; it runs when the current step finishes.";
}

/**
 * Starts the next queued step if the doc is idle. Called whenever a step ends. A step that can't run any
 * more (its finding is gone, no draft) is recorded and skipped so it never blocks the ones behind it.
 */
async function drainQueue(paseo: PaseoApi, slug: string): Promise<void> {
  for (;;) {
    const doc = (await loadState()).docs[slug];
    if (!doc || !doc.queue?.length || isBusy(doc)) return;
    let job: DocJob | undefined;
    await updateState((st) => {
      job = st.docs[slug]?.queue?.shift();
    });
    if (!job) return;
    const result =
      job.kind === "revise"
        ? await startRevise(paseo, slug, { instruction: job.instruction ?? "", findingId: job.findingId }, job.at)
        : job.kind === "publish"
          ? await publishDoc(paseo, slug, true)
          : job.kind === "comments"
            ? await processComments(paseo, slug, true)
            : await pullDoc(paseo, slug, true);
    if (result.ok) return; // running; its end drains the next one
    const message = result.message;
    const at = job.at;
    await patchDoc(slug, (d) => {
      const r = d.revisions?.find((x) => x.at === at);
      if (r) Object.assign(r, { state: "skipped", reply: message });
      else d.error = `Queued step skipped: ${message}`;
    });
  }
}

/** Restarts the queue of any doc left idle with steps waiting (e.g. after a plugin reload lost a run). */
export async function resumeQueues(paseo: PaseoApi): Promise<void> {
  for (const doc of Object.values((await loadState()).docs)) {
    if (doc.queue?.length && !isBusy(doc)) void drainQueue(paseo, doc.slug);
  }
}

/** Starts a revision now. `queuedAt`: the entry in `revisions` a queued request already has. */
async function startRevise(
  paseo: PaseoApi,
  slug: string,
  input: { instruction: string; findingId?: string },
  queuedAt?: string,
): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return { ok: false, message: "Unknown doc." };
  if (isBusy(doc)) return { ok: false, message: "The doc is busy; try again when the current step finishes." };
  const problem = reviseProblem(doc, input);
  if (problem) return { ok: false, message: problem };
  const finding = input.findingId ? doc.forYou.find((f) => f.id === input.findingId) : undefined;
  const runId = randomUUID();
  const previousStage = doc.stage === "failed" || doc.stage === "stopped" ? "ready" : doc.stage;
  const at = queuedAt ?? new Date().toISOString();
  await patchDoc(slug, (d) => {
    d.runId = runId;
    d.stage = "revising";
    d.detail = finding ? `Writer fixing: “${finding.quote.slice(0, 60)}”` : "Writer working on your request";
    d.error = undefined;
    const queued = queuedAt ? d.revisions?.find((x) => x.at === queuedAt) : undefined;
    if (queued) queued.state = "running";
    else d.revisions = [...(d.revisions ?? []), { at, instruction: input.instruction, findingId: finding?.id, quote: finding?.quote, state: "running" as const }].slice(-50);
  });
  void (async () => {
    const setRevision = (patch: Record<string, unknown>) =>
      patchDoc(slug, (d) => {
        const r = d.revisions?.find((x) => x.at === at);
        if (r) Object.assign(r, patch);
      });
    try {
      const current = await ensureCurrent(slug, runId);
      const writer = await ensureWriter(paseo, current);
      // A linked doc is the source of truth: pick up the author's own edits and accepted suggestions
      // before revising, so the change builds on what the doc says now.
      if (current.google) await pullIntoDraft(paseo, current, writer);
      const reply = await runTurn(paseo, writer, revisePrompt({ instruction: input.instruction, finding }), { timeoutMs: REVISE_TIMEOUT_MS, who: "The writer" });
      await ensureCurrent(slug, runId);
      const commit = await gitCommit(current.dir, finding ? `Fix it: ${finding.quote.slice(0, 50)}` : `Ask: ${input.instruction.slice(0, 50)}`);
      const words = wordCount(await readFile(join(current.dir, "draft.md"), "utf8"));
      await setRevision({ state: "done", reply: reply.slice(0, 4000), commit });
      await patchDoc(slug, (d) => {
        d.stage = previousStage === "revising" ? "ready" : previousStage;
        d.detail = undefined;
        d.words = words;
        if (finding) d.forYou = d.forYou.filter((f) => f.id !== finding.id);
      });
      await archive(paseo, writer);
      void drainQueue(paseo, slug);
    } catch (error) {
      if (error instanceof Stale) return;
      const message = (error as Error).message;
      await setRevision({ state: "failed", reply: message.slice(0, 500) });
      await patchDoc(slug, { stage: previousStage === "revising" ? "ready" : previousStage, detail: undefined, error: message.slice(0, 500) });
      void drainQueue(paseo, slug);
    }
  })();
  return { ok: true, message: finding ? "The writer is fixing it…" : "Sent to the writer…" };
}

const GOOGLE_TIMEOUT_MS = 20 * 60 * 1000;

export function googleDocId(urlOrId: string | undefined): string | null {
  if (!urlOrId) return null;
  const m = /\/document\/d\/([\w-]{20,})/.exec(urlOrId) ?? /^([\w-]{20,})$/.exec(urlOrId.trim());
  return m ? m[1] : null;
}

/** Runs one writer step in the background (publish, comments), restoring the stage afterwards. */
async function writerJob(
  paseo: PaseoApi,
  slug: string,
  stage: DocEntry["stage"],
  detail: string,
  work: (doc: DocEntry, writer: string, runId: string) => Promise<void>,
  /** Set when the step is leaving the queue: it starts now instead of queueing again. */
  fromQueue: boolean,
  kind: Exclude<DocJob["kind"], "revise">,
): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return { ok: false, message: "Unknown doc." };
  if (!existsSync(join(doc.dir, "draft.md"))) return { ok: false, message: "There is no draft yet." };
  if (!fromQueue && (isBusy(doc) || doc.queue?.length)) {
    if (doc.queue?.some((j) => j.kind === kind)) return { ok: true, message: "Already queued." };
    await patchDoc(slug, (d) => {
      d.queue = [...(d.queue ?? []), { at: new Date().toISOString(), kind }];
    });
    void drainQueue(paseo, slug);
    return { ok: true, message: queuedMessage(doc) };
  }
  if (isBusy(doc)) return { ok: false, message: "The doc is busy; try again when the current step finishes." };
  const runId = randomUUID();
  await patchDoc(slug, { runId, stage, detail, error: undefined });
  log(slug, detail);
  void (async () => {
    try {
      const current = await ensureCurrent(slug, runId);
      const writer = await ensureWriter(paseo, current);
      await work(current, writer, runId);
      await ensureCurrent(slug, runId);
      await patchDoc(slug, { stage: "ready", detail: undefined });
      await archive(paseo, writer);
      void drainQueue(paseo, slug);
    } catch (error) {
      if (error instanceof Stale) return;
      const message = (error as Error).message;
      console.error(`[docs] ${slug}: ${stage} failed:`, message);
      await patchDoc(slug, { stage: "ready", detail: undefined, error: message.slice(0, 500) });
      void drainQueue(paseo, slug);
    }
  })();
  return { ok: true, message: `${detail}…` };
}

/**
 * Publish to Google Docs. A doc that already has a Google Doc (picked up or previously published) gets
 * the local changes as suggested edits; otherwise the writer creates a new doc or fills an empty existing
 * doc. Only on the user's click, and a doc that already existed is only ever changed as suggestions.
 */
export async function publishDoc(paseo: PaseoApi, slug: string, fromQueue = false): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  const suggesting = !!doc?.google;
  return writerJob(paseo, slug, "publishing", suggesting ? "Suggesting changes in Google Docs" : "Publishing to Google Docs", async (d, writer, runId) => {
    const existing = googleDocId(d.existingDoc) ?? d.google?.docId ?? null;
    const raw = await runTurnJson(
      paseo,
      writer,
      publishPrompt({ title: d.title, folderId: settings().docs.driveFolderId.trim(), existingDocId: existing }),
      // Any object: {"docId", "url", "suggested"} or {"error"}.
      "",
      { timeoutMs: GOOGLE_TIMEOUT_MS, who: "The writer" },
    );
    await ensureCurrent(slug, runId);
    if (typeof raw.error === "string" && raw.error) throw new Error(raw.error);
    const docId = typeof raw.docId === "string" ? raw.docId : googleDocId(String(raw.url ?? "")) ?? d.google?.docId ?? null;
    if (!docId) throw new Error("The writer did not report the doc's ID.");
    const url = typeof raw.url === "string" && raw.url.startsWith("https://") ? raw.url : `https://docs.google.com/document/d/${docId}/edit`;
    const at = new Date().toISOString();
    await patchDoc(slug, { google: d.google ? { ...d.google, publishedAt: at } : { docId, url, publishedAt: at } });
    // The writer rewrote draft.md to the intended result in suggest mode; a new doc was created from it.
    await markSuggested(d.dir);
    await gitCommit(d.dir, `${suggesting ? "Suggested changes in" : "Published to"} Google Docs: ${url}`);
    const suggested = typeof raw.suggested === "number" ? raw.suggested : null;
    if (suggesting) {
      await notify(
        suggested ? "Suggestions added to the Google Doc" : "The Google Doc is already up to date",
        `${d.title}${suggested ? `: ${suggested} suggested edit(s) to accept or reject` : ""}`,
        `docs-pub:${slug}:${at}`,
      );
    } else {
      await notify("Doc published", `${d.title}: ${url}`, `docs-pub:${slug}:${at}`);
    }
  }, fromQueue, "publish");
}

/** Turn open Google Doc comments into suggested edits (or explained non-changes), then pull the text back. */
export async function processComments(paseo: PaseoApi, slug: string, fromQueue = false): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc?.google) return { ok: false, message: "Publish the doc first." };
  return writerJob(paseo, slug, "commenting", "Processing Google Doc comments", async (d, writer, runId) => {
    const processed = (d.comments ?? []).map((c) => c.commentId);
    const raw = await runTurnJson(paseo, writer, commentsPrompt({ docId: d.google!.docId, processed }), "resolutions", {
      timeoutMs: GOOGLE_TIMEOUT_MS,
      who: "The writer",
    });
    await ensureCurrent(slug, runId);
    const at = new Date().toISOString();
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const resolutions = (Array.isArray(raw.resolutions) ? raw.resolutions : [])
      .filter((r): r is Record<string, unknown> => !!r && typeof r === "object")
      .map((r) => ({
        commentId: str(r.commentId) || randomUUID(),
        author: str(r.author),
        comment: str(r.comment),
        quote: str(r.quote),
        action: r.action === "suggested" ? ("suggested" as const) : ("not-changed" as const),
        explanation: str(r.explanation),
        at,
      }));
    const all = [...(d.comments ?? []), ...resolutions].slice(-200);
    await writeFile(join(d.dir, "comments.json"), JSON.stringify(all, null, 2));
    const words = wordCount(await readFile(join(d.dir, "draft.md"), "utf8"));
    // The writer pulled the doc's accepted text back, so that is now the suggested baseline.
    await markSuggested(d.dir);
    await gitCommit(d.dir, `Processed ${resolutions.length} comment(s) from Google Docs`);
    await patchDoc(slug, { comments: all, commentsProcessedAt: at, words });
    const suggested = resolutions.filter((r) => r.action === "suggested").length;
    await notify("Comments processed", `${d.title}: ${resolutions.length} comment(s), ${suggested} suggestion(s)`, `docs-com:${slug}:${at}`);
  }, fromQueue, "comments");
}

/** Pull the author's current version of the linked Google Doc into draft.md (their edits included). */
export async function pullDoc(paseo: PaseoApi, slug: string, fromQueue = false): Promise<{ ok: boolean; message: string }> {
  const doc = (await loadState()).docs[slug];
  if (!doc?.google) return { ok: false, message: "Link a Google Doc first." };
  return writerJob(paseo, slug, "pulling", "Pulling the Google Doc", async (d, writer) => {
    await pullIntoDraft(paseo, d, writer);
    await gitCommit(d.dir, "Pulled the Google Doc");
    await notify("Draft pulled from Google Doc", d.title, `docs-pull:${slug}:${new Date().toISOString()}`);
  }, fromQueue, "pull");
}

/** Commits that touched the draft, newest first. */
export async function draftHistory(slug: string): Promise<Array<{ commit: string; subject: string; at: string }>> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return [];
  const out = await tryRun("git", ["log", "--format=%h%x09%cI%x09%s", "--", "draft.md"], doc.dir);
  return (out ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit, at, ...rest] = line.split("\t");
      return { commit, at, subject: rest.join("\t") };
    });
}

/** Word-level diff of draft.md for one commit ("What changed"). */
export async function draftDiff(slug: string, commit: string): Promise<string> {
  const doc = (await loadState()).docs[slug];
  if (!doc || !/^[0-9a-f]{4,40}$/.test(commit)) return "";
  const out = await tryRun("git", ["show", "--format=", "--word-diff=plain", "--unified=1", commit, "--", "draft.md"], doc.dir);
  // Drop the diff header lines; keep hunks.
  return (out ?? "")
    .split("\n")
    .filter((l) => !/^(diff --git|index |--- |\+\+\+ |new file mode)/.test(l))
    .join("\n")
    .trim();
}

export async function readDraft(slug: string): Promise<string | null> {
  const doc = (await loadState()).docs[slug];
  if (!doc) return null;
  return readFile(join(doc.dir, "draft.md"), "utf8").catch(() => null);
}
