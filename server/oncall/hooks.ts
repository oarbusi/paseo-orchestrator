import type { PluginServerContext } from "@getpaseo/plugin/server";
import { META } from "../config";
import { answerReadOnly, finalAssistantText } from "../review-loop";
import { setPaseo } from "../runtime";
import { updateState } from "../state";
import { onJobDone } from "./core";

function metadataOf(metadata: Record<string, unknown> | null | undefined): { role?: string; job?: string } | undefined {
  return metadata?.[META] as { role?: string; job?: string } | undefined;
}

function jobId(metadata: Record<string, unknown> | null | undefined): string | null {
  const meta = metadataOf(metadata);
  return meta?.role === "oncall-job" && typeof meta.job === "string" ? meta.job : null;
}

/** A repro agent spawned from a triage job; its completion is recorded on the job. */
function reproJobId(metadata: Record<string, unknown> | null | undefined): string | null {
  const meta = metadataOf(metadata);
  return meta?.role === "oncall-repro" && typeof meta.job === "string" ? meta.job : null;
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
      const reproId = reproJobId(event.agent.metadata);
      if (reproId) {
        const ok = event.outcome.kind === "completed";
        const result = ok ? await finalAssistantText(paseo, event.agent.id, event.turnId).catch(() => null) : null;
        await updateState((s) => {
          const j = s.oncall.jobs[reproId];
          if (j?.repro?.agentId === event.agent.id && j.repro.state === "running") {
            j.repro.state = ok ? "done" : "failed";
            j.repro.result = result?.slice(0, 600) || undefined;
            if (!ok) j.repro.error = "The repro agent did not finish.";
          }
        });
        return;
      }
      const id = jobId(event.agent.metadata);
      if (!id) return;
      const ok = event.outcome.kind === "completed";
      const text = ok ? await finalAssistantText(paseo, event.agent.id, event.turnId).catch(() => null) : null;
      await onJobDone(paseo, event.agent.id, id, text, ok).catch((e) => console.error(`[oncall] ${id}:`, e));
    }),
    server.addHook("agent.permission.before", async (event, { paseo }) => {
      // Repro agents must run commands, so their permission prompts reach the user (or mode classifier).
      if (!jobId(event.agent.metadata) && !isReviewAgent(event.agent.metadata)) return;
      await answerReadOnly(paseo, event.agent.id, event.request);
    }),
  ];
}
