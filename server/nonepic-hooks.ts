import type { PluginServerContext } from "@getpaseo/plugin/server";
import { META } from "./config";
import { onTriageDone } from "./nonepic";
import { answerReadOnly, finalAssistantText } from "./review-loop";
import { setPaseo } from "./runtime";

function triageTicket(metadata: Record<string, unknown> | null | undefined): string | null {
  const meta = metadata?.[META] as { role?: string; ticket?: string } | undefined;
  return meta?.role === "triage" && typeof meta.ticket === "string" ? meta.ticket : null;
}

export function registerNonEpicHooks(server: PluginServerContext): Array<() => void> {
  return [
    // Triage agents are background agents, so the review-loop hook (which skips those) never sees them.
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      setPaseo(paseo);
      const key = triageTicket(event.agent.metadata);
      if (!key) return;
      const ok = event.outcome.kind === "completed";
      const text = ok ? await finalAssistantText(paseo, event.agent.id, event.turnId).catch(() => null) : null;
      await onTriageDone(paseo, event.agent.id, key, text, ok).catch((error) => console.error(`[nonepic] ${key}:`, error));
    }),
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      if (!triageTicket(event.agent.metadata)) return;
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}
