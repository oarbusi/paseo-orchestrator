import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOC_TEMPLATES, STATE_DIR } from "../config";
import { run, tryRun } from "../exec";

let root: string | null = null;

/** The plugin's own directory (holds writing/rules and writing/vale). */
export async function pluginRoot(): Promise<string> {
  if (root) return root;
  // Walk up from this module to the folder with paseo-plugin.json.
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i += 1) {
      if (existsSync(join(dir, "paseo-plugin.json")) && existsSync(join(dir, "writing"))) return (root = dir);
      dir = dirname(dir);
    }
  } catch {
    // import.meta.url not a file URL (bundled); fall back to the CLI.
  }
  const out = await tryRun("/Applications/Paseo.app/Contents/Resources/bin/paseo", ["plugin", "ls", "--json"]);
  const found = out ? (JSON.parse(out) as Array<{ id: string; path: string }>).find((p) => p.id === "paseo-orchestrator") : undefined;
  if (found && existsSync(join(found.path, "writing"))) return (root = found.path);
  throw new Error("Could not find the plugin folder with the writing rules.");
}

export async function rulesDir(): Promise<string> {
  return join(await pluginRoot(), "writing", "rules");
}

export async function valeConfig(): Promise<string> {
  return join(await pluginRoot(), "writing", "vale", ".vale.ini");
}

/** A fenced block under a heading of writing-guide.md, e.g. the Self-review prompt. */
export async function guidePrompt(heading: RegExp): Promise<string> {
  const text = await readFile(await writingGuidePath(), "utf8");
  const sections = text.split(/^## /m);
  const section = sections.find((s) => heading.test(s.split("\n")[0]));
  const block = section ? /```text\n([\s\S]*?)```/.exec(section) : null;
  if (!block) throw new Error(`writing-guide.md has no prompt under a heading matching ${heading}.`);
  return block[1].trim();
}

/** The team writing guide is an internal doc kept outside the repo (state dir); fall back to a repo copy if someone ships their own. */
export async function writingGuidePath(): Promise<string> {
  const inState = join(STATE_DIR, "writing-guide.md");
  if (existsSync(inState)) return inState;
  return join(await pluginRoot(), "writing", "rules", "writing-guide.md");
}

const TEMPLATE_TTL_MS = 60 * 60 * 1000;
const templateCache = new Map<string, { at: number; text: string }>();

/** The team's template skill for a doc type, read live from the configured skills repo (cached for an hour). */
export async function templateFor(type: string): Promise<string | null> {
  const path = DOC_TEMPLATES.templateSkills[type];
  if (!path) return null;
  const cached = templateCache.get(path);
  if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) return cached.text;
  const text = await run("gh", ["api", "-H", "Accept: application/vnd.github.raw", `repos/${DOC_TEMPLATES.templateRepo}/contents/${path}`]);
  templateCache.set(path, { at: Date.now(), text });
  return text;
}

export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, 50)
      .replace(/-$/, "") || "doc"
  );
}

/** Words of prose (code blocks and the authorship line excluded). */
export function wordCount(markdown: string): number {
  const prose = markdown.replace(/```[\s\S]*?```/g, " ").replace(/^Written by .*$/m, " ");
  return (prose.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
}

export async function gitCommit(dir: string, message: string): Promise<string | undefined> {
  await run("git", ["add", "-A"], dir);
  const status = await run("git", ["status", "--porcelain"], dir);
  if (status.trim()) {
    await run("git", ["-c", "user.name=Paseo Docs", "-c", "user.email=docs@paseo.local", "commit", "-q", "-m", message], dir);
  }
  return (await tryRun("git", ["rev-parse", "--short", "HEAD"], dir))?.trim();
}
