import type { PluginServerContext } from "@getpaseo/plugin/server";
import { META } from "../config";
import { answerReadOnly, finalAssistantText } from "../review-loop";
import { setPaseo } from "../runtime";
import { onJobDone } from "./core";

function jobId(metadata: Record<string, unknown> | null | undefined): string | null {
  const meta = metadata?.[META] as { role?: string; job?: string } | undefined;
  return meta?.role === "oncall-job" && typeof meta.job === "string" ? meta.job : null;
}

/** The read-only reviewer takes permission prompts too, but its turns are not job completions. */
function isReviewAgent(metadata: Record<string, unknown> | null | undefined): boolean {
  const meta = metadata?.[META] as { role?: string } | undefined;
  return meta?.role === "oncall-review";
}

export function registerOncallHooks(server: PluginServerContext): Array<() => void> {
  return [
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      setPaseo(paseo);
      const id = jobId(event.agent.metadata);
      if (!id) return;
      const ok = event.outcome.kind === "completed";
      const text = ok ? await finalAssistantText(paseo, event.agent.id, event.turnId).catch(() => null) : null;
      await onJobDone(paseo, event.agent.id, id, text, ok).catch((e) => console.error(`[oncall] ${id}:`, e));
    }),
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      if (!jobId(event.agent.metadata) && !isReviewAgent(event.agent.metadata)) return;
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}
