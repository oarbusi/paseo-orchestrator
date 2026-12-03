import type { PluginServerContext } from "@getpaseo/plugin/server";
import { JIRA_MCP, ensureScripts } from "./scripts";

/**
 * Gives every agent a read-only Jira MCP scoped to CLOUDP and HELP.
 *
 * Paseo injects MCP servers per launch through agent.open.before, so this works without
 * touching the user's global MCP config. The server is a small stdio child process that
 * reads the PAT from the macOS Keychain; project scoping is enforced inside it, not by
 * prompt instructions.
 */
export function registerJiraMcpHooks(server: PluginServerContext): Array<() => void> {
  return [
    server.addHook("agent.open.before", async ({ request }) => {
      // History views do not start a real session.
      if (request.purpose === "history") return;
      try {
        await ensureScripts();
      } catch (error) {
        // Never fail an agent launch because the helper could not be written; the agent just loses Jira.
        console.error("[jira-mcp] installing the server failed:", error);
        return;
      }
      return {
        ...request,
        mcpServers: {
          ...request.mcpServers,
          jira: {
            type: "stdio",
            command: process.execPath,
            args: [JIRA_MCP],
            // The Paseo daemon/plugin process runs on Electron's binary, so a plain spawn would
            // launch the app instead of Node. ELECTRON_RUN_AS_NODE makes it behave like node.
            env: { ELECTRON_RUN_AS_NODE: "1" },
            // Load the tools up front; they are a handful and the on-call agents need them immediately.
            alwaysLoad: true,
          },
        },
      };
    }),
  ];
}
