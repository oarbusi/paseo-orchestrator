import { ONCALL } from "../config";
import { run } from "../exec";

export interface Cell {
  text: string;
  /** First link in the cell, if any. */
  url: string | null;
  links: Array<{ text: string; url: string }>;
}

export interface Table {
  headers: string[];
  rows: Array<Record<string, Cell>>;
}

export interface DashboardSection {
  title: string;
  summary: string;
  tables: Table[];
  bullets: string[];
  subsections: DashboardSection[];
}

export interface Dashboard {
  updated: string | null;
  fetchedAt: string;
  sha: string | null;
  sections: Record<string, DashboardSection>;
}

const ENTITIES: Record<string, string> = { "&#91;": "[", "&#93;": "]", "&#95;": "_", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#124;": "|" };
function unescape(s: string): string {
  return s.replace(/&#?\w+;/g, (m) => ENTITIES[m] ?? m);
}

function parseCell(raw: string): Cell {
  const links = [...raw.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ text: unescape(m[1]), url: m[2] }));
  const text = unescape(raw.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, "$1")).trim();
  return { text, url: links[0]?.url ?? null, links };
}

function splitRow(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function parseBlock(title: string, lines: string[]): DashboardSection {
  const section: DashboardSection = { title, summary: "", tables: [], bullets: [], subsections: [] };
  const prose: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("|") && lines[i + 1]?.match(/^\|\s*:?-{3}/)) {
      const headers = splitRow(line).map((h) => unescape(h));
      const rows: Array<Record<string, Cell>> = [];
      i += 2;
      while (i < lines.length && lines[i].startsWith("|")) {
        const cells = splitRow(lines[i]);
        rows.push(Object.fromEntries(headers.map((h, k) => [h, parseCell(cells[k] ?? "")])));
        i += 1;
      }
      section.tables.push({ headers, rows });
      continue;
    }
    if (/^\s*-\s+/.test(line)) section.bullets.push(unescape(line.replace(/^\s*-\s+/, "")));
    else if (line.trim() && !section.tables.length) prose.push(unescape(line.trim()));
    i += 1;
  }
  section.summary = prose.join(" ");
  return section;
}

export function parseDashboard(markdown: string): Omit<Dashboard, "fetchedAt" | "sha"> {
  const sections: Record<string, DashboardSection> = {};
  const updated = /\|\s*Updated\s*\|\s*([^|]+)\|/.exec(markdown)?.[1].trim() ?? null;
  const parts = markdown.split(/^## /m).slice(1);
  for (const part of parts) {
    const [titleLine, ...rest] = part.split("\n");
    const title = titleLine.trim();
    const subParts = rest.join("\n").split(/^### /m);
    const section = parseBlock(title, subParts[0].split("\n"));
    for (const sub of subParts.slice(1)) {
      const [subTitle, ...subRest] = sub.split("\n");
      section.subsections.push(parseBlock(subTitle.trim(), subRest));
    }
    sections[title] = section;
  }
  return { updated, sections };
}

/** The dashboard the team workflow publishes (Mon/Wed/Fri), parsed into sections and tables. */
export async function fetchDashboard(): Promise<Dashboard> {
  const raw = JSON.parse(
    await run("gh", ["api", `repos/${ONCALL.dashboardRepo}/contents/${ONCALL.dashboardPath}`]),
  ) as { content: string; sha: string };
  const markdown = Buffer.from(raw.content, "base64").toString("utf8");
  return { ...parseDashboard(markdown), fetchedAt: new Date().toISOString(), sha: raw.sha };
}

/** A file from the configured skills repo (triage policy, dependency skill), cached for an hour. */
const fileCache = new Map<string, { at: number; text: string }>();
export async function teamFile(path: string): Promise<string> {
  const cached = fileCache.get(path);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.text;
  const raw = JSON.parse(await run("gh", ["api", `repos/${ONCALL.dashboardRepo}/contents/${path}`])) as { content: string };
  const text = Buffer.from(raw.content, "base64").toString("utf8");
  fileCache.set(path, { at: Date.now(), text });
  return text;
}
