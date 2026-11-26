import type { PluginServerContext } from "@getpaseo/plugin/server";
import { pollOnce, startPoller } from "./server/poller";
import { registerReviewLoop, reviewNow } from "./server/review-loop";
import { setPaseo } from "./server/runtime";
import { installScripts } from "./server/scripts";
import { listReviews, markSeen } from "./server/reviews";
import { listReviewsRpc, markSeenRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  void installScripts().catch((error) => console.error("[orchestrator] installing scripts failed:", error));

  const removers = registerReviewLoop(server);
  const stopPoller = startPoller();

  server.handle(reviewNowRpc, ({ agentId }, { paseo }) => reviewNow(paseo, agentId));
  server.handle(pollNowRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    return pollOnce(paseo);
  });

  server.handle(listReviewsRpc, (_input, { paseo }) => listReviews(paseo));
  server.handle(markSeenRpc, ({ keys, seen }) => markSeen(keys, seen));

  return () => {
    stopPoller();
    for (const remove of removers) remove();
  };
}
