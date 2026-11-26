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
  url: string;
  summary: string;
  description: string;
  type: string;
  priority: string;
  status: string;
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
    priority?: { name: string };
    status?: { name: string };
    components?: Array<{ name: string }>;
    labels?: string[];
    updated: string;
    comment?: { comments: Array<{ author?: { displayName?: string }; body: string; created: string }> };
  };
}

const FIELDS = "summary,description,issuetype,priority,status,components,labels,updated,comment";

function toTicket(issue: RawIssue): JiraTicket {
  const f = issue.fields;
  return {
    key: issue.key,
    url: new URL(`/browse/${issue.key}`, JIRA_BASE).toString(),
    summary: f.summary,
    description: f.description ?? "",
    type: f.issuetype?.name ?? "",
    priority: f.priority?.name ?? "",
    status: f.status?.name ?? "",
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
async function columnStatusIds(boardId: number, column: string): Promise<string[]> {
  const config = await jira<{ columnConfig: { columns: Array<{ name: string; statuses: Array<{ id: string }> }> } }>(
    `/rest/agile/1.0/board/${boardId}/configuration`,
  );
  const match = config.columnConfig.columns.find((c) => c.name.toLowerCase() === column.toLowerCase());
  if (!match) throw new Error(`Board ${boardId} has no "${column}" column.`);
  return match.statuses.map((s) => s.id);
}

/** JQL of a board quick filter (the agile API has no endpoint for this on Data Center). */
async function quickFilterJql(boardId: number, quickFilterId: number): Promise<string> {
  const model = await jira<{ quickFilterConfig: { quickFilters: Array<{ id: number; query: string }> } }>(
    "/rest/greenhopper/1.0/rapidviewconfig/editmodel.json",
    { query: { rapidViewId: String(boardId) } },
  );
  const filter = model.quickFilterConfig.quickFilters.find((q) => q.id === quickFilterId);
  if (!filter) throw new Error(`Board ${boardId} has no quick filter ${quickFilterId}.`);
  return filter.query;
}

/**
 * Top tickets of a board column, in board rank order, through a quick filter.
 * Tickets assigned to someone else are skipped (unassigned or assigned to the user are kept).
 */
export async function topColumnTickets(input: {
  boardId: number;
  quickFilterId: number;
  column: string;
  limit: number;
}): Promise<{ tickets: JiraTicket[]; total: number }> {
  const [statuses, filter] = await Promise.all([
    columnStatusIds(input.boardId, input.column),
    quickFilterJql(input.boardId, input.quickFilterId),
  ]);
  const jql = `(${filter}) AND status in (${statuses.join(",")}) AND (assignee is EMPTY OR assignee = currentUser())`;
  const page = await jira<{ total: number; issues: RawIssue[] }>(`/rest/agile/1.0/board/${input.boardId}/issue`, {
    query: { jql, maxResults: String(input.limit), fields: FIELDS },
  });
  return { tickets: page.issues.map(toTicket), total: page.total };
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
