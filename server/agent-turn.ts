import type { PaseoApi } from "@getpaseo/client";
import { extractJsonObject } from "./json";
import { finalAssistantText } from "./review-loop";

/** Permission prompts on plugin-managed agents are answered by hooks; wait this long for that. */
const PERMISSION_GRACE_MS = 2 * 60 * 1000;

export interface TurnOptions {
  timeoutMs: number;
  /** Used in error messages, e.g. "The reviewer". */
  who: string;
}

/**
 * Sends a prompt and waits until the agent's turn really ends. `run()` also returns when the agent
 * stops on a permission prompt; the plugin answers those (read-only policies), so keep waiting
 * instead of reading a half-written answer. Returns the final assistant text.
 */
export async function runTurn(paseo: PaseoApi, agentId: string, prompt: string, options: TurnOptions): Promise<string> {
  const ref = paseo.agents.ref(agentId);
  const deadline = Date.now() + options.timeoutMs;
  let result = await ref.run(prompt, { timeoutMs: options.timeoutMs });
  let permissionSince: number | null = null;
  while (result.status === "permission") {
    permissionSince = permissionSince ?? Date.now();
    if (Date.now() - permissionSince > PERMISSION_GRACE_MS) {
      throw new Error(`${options.who} is waiting for a permission it was not granted. Open its session to answer it, then try again.`);
    }
    await new Promise((r) => setTimeout(r, 3000));
    result = await ref.waitForFinish(Math.max(5_000, deadline - Date.now()));
    if (result.status !== "permission") permissionSince = null;
  }
  const minutes = Math.round(options.timeoutMs / 60_000);
  if (result.status === "timeout") throw new Error(`${options.who} did not finish within ${minutes} minutes. Open its session to see what it is doing.`);
  if (result.status === "error") throw new Error(`${options.who} failed: ${result.error ?? "unknown error"}`);
  const text = await finalAssistantText(paseo, agentId, null).catch(() => "");
  return text || result.lastMessage || "";
}

/** Like runTurn, for a JSON answer: asks once more when the reply has no usable JSON object. */
export async function runTurnJson(
  paseo: PaseoApi,
  agentId: string,
  prompt: string,
  requiredKey: string,
  options: TurnOptions,
): Promise<Record<string, unknown>> {
  const first = await runTurn(paseo, agentId, prompt, options);
  try {
    return extractJsonObject(first, requiredKey);
  } catch {
    const retry = await runTurn(
      paseo,
      agentId,
      "Your last reply was not a valid JSON object. Reply again with only the JSON object in a ```json code block, exactly in the format requested.",
      options,
    );
    return extractJsonObject(retry, requiredKey);
  }
}
