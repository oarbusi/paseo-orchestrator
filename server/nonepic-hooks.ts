import type { PluginServerContext } from "@getpaseo/plugin/server";
import { META } from "./config";
import { onRunnerDone, onTriageDone } from "./nonepic";
import { answerReadOnly, finalAssistantText } from "./review-loop";
import { setPaseo } from "./runtime";

function hookTicket(metadata: Record<string, unknown> | null | undefined, role: "triage" | "runner"): string | null {
  const meta = metadata?.[META] as { role?: string; ticket?: string } | undefined;
  return meta?.role === role && typeof meta.ticket === "string" ? meta.ticket : null;
}

export function registerNonEpicHooks(server: PluginServerContext): Array<() => void> {
  return [
    // Triage and runner agents are background agents, so the review-loop hook (which skips those) never sees them.
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      setPaseo(paseo);
      const triageKey = hookTicket(event.agent.metadata, "triage");
      const runnerKey = triageKey ? null : hookTicket(event.agent.metadata, "runner");
      const key = triageKey ?? runnerKey;
      if (!key) return;
      const ok = event.outcome.kind === "completed";
      const text = ok ? await finalAssistantText(paseo, event.agent.id, event.turnId).catch(() => null) : null;
      if (runnerKey) {
        await onRunnerDone(paseo, event.agent.id, key, text, ok).catch((error) => console.error(`[nonepic] ${key}:`, error));
      } else {
        await onTriageDone(paseo, event.agent.id, key, text, ok).catch((error) => console.error(`[nonepic] ${key}:`, error));
      }
    }),
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      // Runners must be able to prompt (they execute commands); only triage is forced read-only.
      if (!hookTicket(event.agent.metadata, "triage")) return;
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}
