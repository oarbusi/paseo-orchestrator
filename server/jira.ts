import { JIRA_BASE, JIRA_KEYCHAIN_SERVICE } from "./config";
import { run } from "./exec";

/** Personal Access Token from the macOS Keychain. Never logged or persisted. */
async function token(): Promise<string> {
  try {
    return (await run("security", ["find-generic-password", "-s", JIRA_KEYCHAIN_SERVICE, "-w"])).trim();
  } catch {
    throw new Error(
      `No Jira token in the Keychain. Run: security add-generic-password -s ${JIRA_KEYCHAIN_SERVICE} -a "$USER" -w`,
    );
  }
}

async function jira<T>(path: string, init: { method?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
  const url = new URL(path, JIRA_BASE);
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${await token()}`,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300);
    throw new Error(`Jira ${init.method ?? "GET"} ${url.pathname} failed (${response.status}): ${text}`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export interface JiraTicket {
  key: string;
  assignee: string | null;
  assigneeName: string | null;
  reporter: string | null;
  url: string;
  summary: string;
  description: string;
  type: string;
  priority: string;
  status: string;
  /** Jira status category: "new", "indeterminate" or "done". */
  statusCategory: string;
  components: string[];
  labels: string[];
  updated: string;
  comments: Array<{ author: string; body: string; created: string }>;
}

interface RawIssue {
  key: string;
  fields: {
    summary: string;
    description: string | null;
    issuetype?: { name: string };
    assignee?: { name: string; displayName: string } | null;
    reporter?: { displayName: string } | null;
    priority?: { name: string };
    status?: { name: string; statusCategory?: { key: string } };
    components?: Array<{ name: string }>;
    labels?: string[];
    updated: string;
    comment?: { comments: Array<{ author?: { displayName?: string }; body: string; created: string }> };
  };
}

const FIELDS = "summary,description,issuetype,priority,status,components,labels,updated,comment,assignee,reporter";

function toTicket(issue: RawIssue): JiraTicket {
  const f = issue.fields;
  return {
    key: issue.key,
    assignee: f.assignee?.displayName ?? null,
    assigneeName: f.assignee?.name ?? null,
    reporter: f.reporter?.displayName ?? null,
    url: new URL(`/browse/${issue.key}`, JIRA_BASE).toString(),
    summary: f.summary,
    description: f.description ?? "",
    type: f.issuetype?.name ?? "",
    priority: f.priority?.name ?? "",
    status: f.status?.name ?? "",
    statusCategory: f.status?.statusCategory?.key ?? "",
    components: (f.components ?? []).map((c) => c.name),
    labels: f.labels ?? [],
    updated: f.updated,
    comments: (f.comment?.comments ?? []).slice(-5).map((c) => ({
      author: c.author?.displayName ?? "unknown",
      body: c.body,
      created: c.created,
    })),
  };
}

/** Status ids of a board column, by column name. */
export async function columnStatusIds(boardId: number, column: string): Promise<string[]> {
  const config = await jira<{ columnConfig: { columns: Array<{ name: string; statuses: Array<{ id: string }> }> } }>(
    `/rest/agile/1.0/board/${boardId}/configuration`,
  );
  const match = config.columnConfig.columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
  if (!match) throw new Error(`Board ${boardId} has no "${column}" column.`);
  return match.statuses.map((s) => s.id);
}

/** JQL of a board quick filter (the agile API has no endpoint for this on Data Center). */
export async function quickFilterJql(boardId: number, quickFilterId: number): Promise<string> {
  const model = await jira<{ quickFilterConfig: { quickFilters: Array<{ id: number; query: string }> } }>(
    "/rest/greenhopper/1.0/rapidviewconfig/editmodel.json",
    { query: { rapidViewId: String(boardId) } },
  );
  const filter = model.quickFilterConfig.quickFilters.find((q) => q.id === quickFilterId);
  if (!filter) throw new Error(`Board ${boardId} has no quick filter ${quickFilterId}.`);
  return filter.query;
}

/**
 * Tickets of a board column, in board rank order, through a quick filter. Pages through the whole column
 * unless `limit` caps it. Tickets assigned to someone else are skipped (unassigned or assigned to the user are kept).
 */
export async function topColumnTickets(input: {
  boardId: number;
  quickFilterId: number;
  column: string;
  limit?: number;
}): Promise<{ tickets: JiraTicket[]; total: number }> {
  const [statuses, filter] = await Promise.all([
    columnStatusIds(input.boardId, input.column),
    quickFilterJql(input.boardId, input.quickFilterId),
  ]);
  const jql = `(${filter}) AND status in (${statuses.join(",")}) AND (assignee is EMPTY OR assignee = currentUser())`;
  const PAGE = 50;
  const issues: RawIssue[] = [];
  let total = 0;
  while (!input.limit || issues.length < input.limit) {
    const page = await jira<{ total: number; issues: RawIssue[] }>(`/rest/agile/1.0/board/${input.boardId}/issue`, {
      query: { jql, startAt: String(issues.length), maxResults: String(PAGE), fields: FIELDS },
    });
    total = page.total;
    issues.push(...page.issues);
    if (!page.issues.length || issues.length >= total) break;
  }
  return { tickets: (input.limit ? issues.slice(0, input.limit) : issues).map(toTicket), total };
}

export async function getTicket(key: string): Promise<JiraTicket> {
  return toTicket(await jira<RawIssue>(`/rest/api/2/issue/${encodeURIComponent(key)}`, { query: { fields: FIELDS } }));
}

let me: { name: string; displayName: string } | null = null;
export async function myself(): Promise<{ name: string; displayName: string }> {
  me = me ?? (await jira<{ name: string; displayName: string }>("/rest/api/2/myself"));
  return me;
}

export async function assignToMe(key: string): Promise<void> {
  const { name } = await myself();
  await jira(`/rest/api/2/issue/${encodeURIComponent(key)}/assignee`, { method: "PUT", body: { name } });
}

/** Transitions the ticket to the named status. Returns false when no such transition is available. */
export async function transitionTo(key: string, status: string): Promise<boolean> {
  const { transitions } = await jira<{ transitions: Array<{ id: string; name: string; to?: { name: string } }> }>(
    `/rest/api/2/issue/${encodeURIComponent(key)}/transitions`,
  );
  const wanted = status.toLowerCase();
  const match =
    transitions.find((t) => t.to?.name.toLowerCase() === wanted) ?? transitions.find((t) => t.name.toLowerCase() === wanted);
  if (!match) return false;
  await jira(`/rest/api/2/issue/${encodeURIComponent(key)}/transitions`, { method: "POST", body: { transition: { id: match.id } } });
  return true;
}

/** Board issues for a JQL fragment (scoped by the board's own filter), in board rank order. */
export async function boardTickets(boardId: number, jql: string, limit: number): Promise<{ tickets: JiraTicket[]; total: number }> {
  const page = await jira<{ total: number; issues: RawIssue[] }>(`/rest/agile/1.0/board/${boardId}/issue`, {
    query: { jql, maxResults: String(limit), fields: FIELDS },
  });
  return { tickets: page.issues.map(toTicket), total: page.total };
}

export async function addComment(key: string, body: string): Promise<string> {
  const created = await jira<{ id: string }>(`/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { method: "POST", body: { body } });
  return new URL(`/browse/${key}?focusedCommentId=${created.id}`, JIRA_BASE).toString();
}

export async function addLabel(key: string, label: string): Promise<void> {
  await jira(`/rest/api/2/issue/${encodeURIComponent(key)}`, { method: "PUT", body: { update: { labels: [{ add: label }] } } });
}

/** Creates a ticket (used for the internal CLOUDP tracking item of a triaged HELP ticket). */
export async function createTicket(input: { project: string; type: string; summary: string; description: string }): Promise<{ key: string; url: string }> {
  const created = await jira<{ key: string }>("/rest/api/2/issue", {
    method: "POST",
    body: {
      fields: {
        project: { key: input.project },
        issuetype: { name: input.type },
        summary: input.summary,
        description: input.description,
      },
    },
  });
  return { key: created.key, url: new URL(`/browse/${created.key}`, JIRA_BASE).toString() };
}

/** GitHub issue/PR URLs linked from the ticket (remote links), for triage context. */
export async function remoteLinks(key: string): Promise<string[]> {
  const links = await jira<Array<{ object?: { url?: string } }>>(`/rest/api/2/issue/${encodeURIComponent(key)}/remotelink`).catch(() => []);
  return links.map((l) => l.object?.url ?? "").filter((u) => /github\.com\/[^/]+\/[^/]+\/(issues|pull)\/\d+/.test(u));
}
