/**
 * Self-contained MCP server (stdio, newline-delimited JSON-RPC) for reading Jira Data Center
 * tickets with the PAT in the macOS Keychain. It is written to disk by installScripts() and
 * injected into agents by the agent.open.before hook.
 *
 * Read-only on purpose: it only issues GET requests, and it refuses any ticket outside
 * JIRA_PROJECTS (CLOUDP and HELP) both by key and by JQL scoping.
 *
 * Kept dependency-free and free of template literals so it can run as a plain `node` child
 * process without resolving anything from the plugin's node_modules.
 */
export const JIRA_MCP_SERVER = String.raw`#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);
const BASE = "__BASE__";
const SERVICE = "__SERVICE__";
const PROJECTS = __PROJECTS__;
const KEY_RE = new RegExp("^(" + PROJECTS.join("|") + ")-\\d+$");
const FIELDS = "summary,description,issuetype,priority,status,components,labels,created,updated,comment,assignee,reporter,issuelinks,project";
const SCOPE = "project in (" + PROJECTS.join(",") + ")";

let cachedToken = null;
async function token() {
  if (cachedToken) return cachedToken;
  try {
    const result = await exec("security", ["find-generic-password", "-s", SERVICE, "-w"]);
    cachedToken = result.stdout.trim();
    return cachedToken;
  } catch {
    throw new Error("No Jira token in the macOS Keychain (service " + SERVICE + ").");
  }
}

async function jira(path, query) {
  const url = new URL(path, BASE);
  for (const key of Object.keys(query || {})) url.searchParams.set(key, query[key]);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + (await token()), Accept: "application/json" },
  });
  if (!response.ok) {
    const text = (await response.text()).slice(0, 300);
    throw new Error("Jira GET " + url.pathname + " failed (" + response.status + "): " + text);
  }
  if (response.status === 204) return null;
  return await response.json();
}

function clip(value, max) {
  const text = value == null ? "" : String(value);
  return text.length > max ? text.slice(0, max) + "\n…[truncated]" : text;
}

function person(value) {
  return value ? (value.displayName || value.name || null) : null;
}

function linked(issue) {
  const issues = [];
  let omitted = 0;
  for (const link of issue.fields.issuelinks || []) {
    const other = link.outwardIssue || link.inwardIssue;
    if (!other) continue;
    // Keep the project allowlist in force for linked tickets too.
    if (!KEY_RE.test(other.key)) {
      omitted += 1;
      continue;
    }
    const fields = other.fields || {};
    issues.push({
      key: other.key,
      url: BASE + "/browse/" + other.key,
      direction: link.outwardIssue ? "outward" : "inward",
      relationship: link.outwardIssue ? (link.type && link.type.outward) : (link.type && link.type.inward),
      type: link.type && link.type.name,
      summary: fields.summary,
      status: fields.status && fields.status.name,
      issueType: fields.issuetype && fields.issuetype.name,
      priority: fields.priority && fields.priority.name,
      updated: fields.updated,
    });
  }
  return { issues: issues, omitted: omitted };
}

function mapTicket(issue) {
  const fields = issue.fields || {};
  const comments = (fields.comment && fields.comment.comments) || [];
  const links = linked(issue);
  return {
    key: issue.key,
    url: BASE + "/browse/" + issue.key,
    summary: fields.summary,
    status: fields.status && fields.status.name,
    statusCategory: fields.status && fields.status.statusCategory && fields.status.statusCategory.key,
    type: fields.issuetype && fields.issuetype.name,
    priority: fields.priority && fields.priority.name,
    assignee: person(fields.assignee),
    reporter: person(fields.reporter),
    components: (fields.components || []).map(function (c) { return c.name; }),
    labels: fields.labels || [],
    created: fields.created,
    updated: fields.updated,
    description: clip(fields.description, 20000),
    comments: comments.slice(-10).map(function (c) {
      return { author: person(c.author) || "unknown", created: c.created, body: clip(c.body, 4000) };
    }),
    linkedIssues: links.issues,
    /** Links to tickets outside the allowlist are counted but their keys and content are not returned. */
    linkedIssuesOmitted: links.omitted,
  };
}

async function remoteLinks(key) {
  const links = await jira("/rest/api/2/issue/" + encodeURIComponent(key) + "/remotelink").catch(function () { return []; });
  return (links || []).map(function (l) { return l && l.object && l.object.url; }).filter(Boolean);
}

function checkKey(raw) {
  const key = String(raw || "").trim().toUpperCase();
  if (!KEY_RE.test(key)) {
    throw new Error("Only " + PROJECTS.join(" and ") + " tickets are accessible (got " + JSON.stringify(raw) + ").");
  }
  return key;
}

async function getTicket(raw) {
  const key = checkKey(raw);
  const issue = await jira("/rest/api/2/issue/" + encodeURIComponent(key), { fields: FIELDS });
  const ticket = mapTicket(issue);
  ticket.remoteLinks = await remoteLinks(key);
  return ticket;
}

async function search(input) {
  let jql = String((input && input.jql) || "").trim();
  const order = jql.search(/\border\s+by\b/i);
  if (order >= 0) jql = jql.slice(0, order).trim();
  const scoped = SCOPE + (jql ? " AND (" + jql + ")" : "") + " ORDER BY updated DESC";
  let limit = Number(input && input.limit);
  if (!Number.isFinite(limit) || limit <= 0) limit = 20;
  limit = Math.min(Math.floor(limit), 50);
  const page = await jira("/rest/api/2/search", {
    jql: scoped,
    maxResults: String(limit),
    fields: "summary,status,issuetype,priority,assignee,updated,labels,components",
  });
  const issues = page.issues || [];
  return {
    total: page.total,
    shown: issues.length,
    jql: scoped,
    tickets: issues.map(function (issue) {
      const fields = issue.fields || {};
      return {
        key: issue.key,
        url: BASE + "/browse/" + issue.key,
        summary: fields.summary,
        status: fields.status && fields.status.name,
        type: fields.issuetype && fields.issuetype.name,
        priority: fields.priority && fields.priority.name,
        assignee: person(fields.assignee),
        updated: fields.updated,
        labels: fields.labels || [],
        components: (fields.components || []).map(function (c) { return c.name; }),
      };
    }),
  };
}

const KEY_SCHEMA = {
  type: "object",
  properties: { key: { type: "string", description: "Ticket key, e.g. HELP-123456" } },
  required: ["key"],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: "jira_get_ticket",
    description: "Read one Jira Data Center ticket in full: summary, status, description, latest comments, linked issues and GitHub remote links. Read-only. Only " + PROJECTS.join(" and ") + " projects are accessible.",
    inputSchema: KEY_SCHEMA,
  },
  {
    name: "jira_linked_tickets",
    description: "List the tickets linked to a " + PROJECTS.join(" or ") + " ticket (outward and inward links) with status and summary. Read-only. Follow up with jira_get_ticket on the linked keys that matter.",
    inputSchema: KEY_SCHEMA,
  },
  {
    name: "jira_search",
    description: "Search " + PROJECTS.join(" and ") + " tickets with JQL. The query is automatically scoped to " + SCOPE + ", so no project clause is needed. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        jql: { type: "string", description: "JQL conditions without a project clause, e.g. text ~ \"use_effective_fields\" or status = Open" },
        limit: { type: "number", description: "Maximum results (default 20, max 50)" },
      },
      required: ["jql"],
      additionalProperties: false,
    },
  },
];

async function callTool(name, args) {
  let data;
  if (name === "jira_get_ticket") {
    data = await getTicket(args && args.key);
  } else if (name === "jira_linked_tickets") {
    const ticket = await getTicket(args && args.key);
    data = { key: ticket.key, url: ticket.url, summary: ticket.summary, linkedIssues: ticket.linkedIssues, remoteLinks: ticket.remoteLinks };
  } else if (name === "jira_search") {
    data = await search(args || {});
  } else {
    throw new Error("Unknown tool: " + name);
  }
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function send(payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

async function handle(message) {
  const id = message.id;
  const method = message.method;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: (message.params && message.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "jira", version: "1.0.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }
  if (method === "tools/call") {
    const params = message.params || {};
    try {
      send({ jsonrpc: "2.0", id, result: await callTool(params.name, params.arguments || {}) });
    } catch (error) {
      send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true },
      });
    }
    return;
  }
  if (id !== undefined && id !== null) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } });
  }
}

const lines = createInterface({ input: process.stdin, terminal: false });
lines.on("line", function (line) {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  void handle(message).catch(function (error) {
    if (message && message.id !== undefined && message.id !== null) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  });
});
`;
