import type { PluginServerContext } from "@getpaseo/plugin/server";
import { pollOnce, startPendingReview, startPoller } from "./server/poller";
import { registerReviewLoop, reviewNow } from "./server/review-loop";
import { setPaseo } from "./server/runtime";
import { installScripts } from "./server/scripts";
import { listReviews, markSeen, setHidden } from "./server/reviews";
import { hideReviewsRpc, babysitCandidatesRpc, babysitStartRpc, draftReviewRpc, startPendingReviewRpc, listReviewsRpc, markSeenRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";
import { startDraft } from "./server/drafts";
import { adoptPr, babysitCandidates } from "./server/babysit";
import { backfillPaseoWorktrees, registerWorktreeSkills } from "./server/worktree-skills";

export default function contribute(server: PluginServerContext) {
  void installScripts().catch((error) => console.error("[orchestrator] installing scripts failed:", error));

  const removers = [...registerReviewLoop(server), ...registerWorktreeSkills(server)];
  void backfillPaseoWorktrees().catch((error) => console.error("[worktree-skills] backfill failed:", error));
  const stopPoller = startPoller();

  server.handle(reviewNowRpc, ({ agentId }, { paseo }) => reviewNow(paseo, agentId));
  server.handle(pollNowRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    return pollOnce(paseo);
  });

  server.handle(listReviewsRpc, (_input, { paseo }) => listReviews(paseo));
  server.handle(markSeenRpc, ({ keys, seen }) => markSeen(keys, seen));
  server.handle(hideReviewsRpc, ({ keys, hidden }) => setHidden(keys, hidden));
  server.handle(babysitStartRpc, ({ url }, { paseo }) => {
    setPaseo(paseo);
    return adoptPr(paseo, url);
  });
  server.handle(babysitCandidatesRpc, (_input, { paseo }) => babysitCandidates(paseo));
  server.handle(startPendingReviewRpc, ({ key, mode }, { paseo }) => {
    setPaseo(paseo);
    return startPendingReview(paseo, key, mode);
  });
  server.handle(draftReviewRpc, ({ key }, { paseo }) => {
    setPaseo(paseo);
    return startDraft(paseo, key);
  });

  return () => {
    stopPoller();
    for (const remove of removers) remove();
  };
}
