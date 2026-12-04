import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isAbsolute, relative, resolve } from "node:path";
import { META } from "../config";
import { answerReadOnly } from "../review-loop";
import { setPaseo } from "../runtime";
import { loadState, type DocEntry } from "../state";
import { googleDocId, type DocAgentMeta } from "./pipeline";

type PermissionRequest = Parameters<typeof answerReadOnly>[2];

function docMeta(metadata: Record<string, unknown> | null | undefined): DocAgentMeta | null {
  const meta = metadata?.[META] as Partial<DocAgentMeta> | undefined;
  return meta?.role === "docs" && typeof meta.doc === "string" && typeof meta.dir === "string" ? (meta as DocAgentMeta) : null;
}

/** MCP tools that only read (Google Docs/Drive, Glean…); anything that writes, shares or sends is refused. */
const READ_TOOL = /(read|search|get|list|fetch|download|query|find|view)/i;
const WRITE_TOOL = /(create|update|delete|trash|share|copy|send|post|write|append|insert|clear|move|edit|upload)/i;

function inside(dir: string, path: unknown): boolean {
  if (typeof path !== "string" || !path) return false;
  const rel = relative(dir, resolve(dir, path));
  return !rel.startsWith("..") && !isAbsolute(rel);
}

/** Google Doc IDs mentioned as sources (or in the author's thinking): read-only material. */
function referencedDocIds(doc: DocEntry | undefined): Set<string> {
  const ids = new Set<string>();
  const text = [...(doc?.sources ?? []), doc?.thinking ?? ""].join("\n");
  for (const m of text.matchAll(/\/document\/d\/([\w-]{20,})/g)) ids.add(m[1]);
  return ids;
}

/**
 * Google Docs writes are allowed only for the doc this task is handling:
 * - a source doc is never touched, even if the writer read its content;
 * - a doc that already existed (picked up, or passed as a publish target) only accepts SUGGEST;
 * - a doc created by this plugin may be cleaned up with EDIT while publishing.
 * Reading any doc is fine; only writes are gated here.
 */
async function googleWrite(meta: DocAgentMeta, req: PermissionRequest): Promise<true | string> {
  const doc = (await loadState()).docs[meta.doc];
  const isUpdate = /_docs__update_doc$/i.test(req.name ?? "");
  if (!isUpdate) {
    // create_file: only when this doc has no Google Doc yet and isn't already targeting an existing one.
    return doc?.google?.docId || doc?.existingDoc
      ? "This doc already has a Google Doc; use Suggest changes instead of creating another."
      : true;
  }
  const target = typeof req.input?.documentId === "string" ? req.input.documentId : "";
  if (!target) return "update_doc must name the document to update.";
  const handled = [doc?.google?.docId, googleDocId(doc?.existingDoc)].filter((id): id is string => !!id);
  if (referencedDocIds(doc).has(target) && !handled.includes(target)) {
    return "That Google Doc is only a source. Docs agents never change a document they read.";
  }
  if (handled.length && !handled.includes(target)) return "Only the doc this task is handling may be edited.";
  const control = req.input?.writeControl as { writeMode?: unknown } | undefined;
  // Google treats an omitted mode as EDIT.
  const mode = typeof control?.writeMode === "string" ? control.writeMode.toUpperCase() : "EDIT";
  if (!handled.length) {
    // Initial publish: create_file just made the doc, so its id isn't in state yet. The only direct
    // edit allowed is the markdown-import cleanup ("**" → "") on that new doc; anything else is refused.
    const requests = Array.isArray(req.input?.requests) ? req.input.requests : [];
    const cleanupOnly = requests.length > 0 && requests.every(isImportCleanup);
    return cleanupOnly ? true : "Only the Google Doc created by this publish step may be changed, and only to clean up import artifacts.";
  }
  if ((doc?.google || doc?.existingDoc) && mode !== "SUGGEST") {
    return 'Changes to an existing doc must be suggestions (writeControl {"writeMode": "SUGGEST"}).';
  }
  return true;
}

/** The single replaceAllText request that removes literal "**" left by Google's markdown import. */
function isImportCleanup(request: unknown): boolean {
  if (!request || typeof request !== "object") return false;
  const replace = (request as Record<string, unknown>).replaceAllText;
  if (!replace || typeof replace !== "object") return false;
  const criteria = (replace as Record<string, unknown>).containsText;
  if (!criteria || typeof criteria !== "object") return false;
  return (criteria as Record<string, unknown>).text === "**" && (replace as Record<string, unknown>).replaceText === "";
}

async function answer(paseo: PaseoApi, meta: DocAgentMeta, agentId: string, req: PermissionRequest): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  const allow = () => ref.respondToPermission({ requestId: req.id, response: { behavior: "allow" } });
  const deny = (message: string) => ref.respondToPermission({ requestId: req.id, response: { behavior: "deny", message } });
  const name = req.name ?? "";
  // Publishing and comment processing: the writer may create a Doc and edit/suggest in Docs, nothing else
  // (no share, trash, copy, move or Drive metadata changes). Google Docs writes are scoped to the handled doc.
  if (meta.docRole === "writer" && req.kind === "tool" && /^mcp__.*google.?(drive__create_file|docs__update_doc)$/i.test(name)) {
    const verdict = await googleWrite(meta, req);
    return verdict === true ? allow() : deny(verdict);
  }
  if (req.kind === "tool" && name.startsWith("mcp__")) {
    if (READ_TOOL.test(name) && !WRITE_TOOL.test(name)) return allow();
    return deny("Docs agents may only read from connected tools.");
  }
  if (req.kind === "tool" && /^(WebFetch|WebSearch|ToolSearch|Read|Glob|Grep|LS)$/.test(name)) return allow();
  // The writer edits files in the doc's own folder only.
  if (meta.docRole === "writer" && req.kind === "tool" && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(name)) {
    const target = req.input?.file_path ?? req.input?.path;
    return inside(meta.dir, target) ? allow() : deny(`Only edit files in ${meta.dir}.`);
  }
  // Everything else follows the read-only policy (read-only git/gh/shell commands; no plan prompts).
  return answerReadOnly(paseo, agentId, req);
}

export function registerDocsHooks(server: PluginServerContext): Array<() => void> {
  return [
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      setPaseo(paseo);
      const meta = docMeta(event.agent.metadata);
      if (!meta) return;
      await answer(paseo, meta, event.agent.id, event.request).catch((e) => console.error(`[docs] permission ${meta.doc}:`, e));
    }),
  ];
}
