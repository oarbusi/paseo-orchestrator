import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { isAbsolute, relative, resolve } from "node:path";
import { META } from "../config";
import { answerReadOnly } from "../review-loop";
import { setPaseo } from "../runtime";
import type { DocAgentMeta } from "./pipeline";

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

async function answer(paseo: PaseoApi, meta: DocAgentMeta, agentId: string, req: PermissionRequest): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  const allow = () => ref.respondToPermission({ requestId: req.id, response: { behavior: "allow" } });
  const deny = (message: string) => ref.respondToPermission({ requestId: req.id, response: { behavior: "deny", message } });
  const name = req.name ?? "";
  // Publishing and comment processing: the writer may create a Doc and edit/suggest in Docs, nothing else
  // (no share, trash, copy, move or Drive metadata changes).
  if (meta.docRole === "writer" && req.kind === "tool" && /^mcp__.*google.?(drive__create_file|docs__update_doc)$/i.test(name)) return allow();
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
