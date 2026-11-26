import type { PluginServerContext } from "@getpaseo/plugin/server";
import { pollOnce, startPendingReview, startPoller } from "./server/poller";
import { registerReviewLoop, reviewNow } from "./server/review-loop";
import { getPaseo, setPaseo } from "./server/runtime";
import { refreshBabysat } from "./server/babysit";
import { WATCH_INTERVAL_MS } from "./server/config";
import { installScripts } from "./server/scripts";
import { listReviews, markSeen, setHidden } from "./server/reviews";
import { nonEpicHideRpc, nonEpicRetriageRpc, nonEpicStartRpc, nonEpicTriageRpc, nonEpicViewRpc, hideReviewsRpc, babysitCandidatesRpc, babysitStartRpc, draftReviewRpc, startPendingReviewRpc, listReviewsRpc, markSeenRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";
import { startDraft } from "./server/drafts";
import { nonEpicView, retriage, runTriage, setTicketHidden, startTicket } from "./server/nonepic";
import { registerNonEpicHooks } from "./server/nonepic-hooks";
import { adoptPr, babysitCandidates } from "./server/babysit";
import { backfillPaseoWorktrees, registerWorktreeSkills } from "./server/worktree-skills";

export default function contribute(server: PluginServerContext) {
  void installScripts().catch((error) => console.error("[orchestrator] installing scripts failed:", error));

  const removers = [...registerReviewLoop(server), ...registerWorktreeSkills(server), ...registerNonEpicHooks(server)];
  void backfillPaseoWorktrees().catch((error) => console.error("[worktree-skills] backfill failed:", error));
  const stopPoller = startPoller();
  // Babysitting watcher: checks watched PRs and sends batched wake-ups (no LLM unless there is work).
  let watching = false;
  const watcher = setInterval(() => {
    const paseo = getPaseo();
    if (!paseo || watching) return;
    watching = true;
    void refreshBabysat(paseo)
      .catch((error) => console.error("[babysit] watcher:", error))
      .finally(() => (watching = false));
  }, WATCH_INTERVAL_MS);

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
  server.handle(startPendingReviewRpc, ({ key, mode, notes }, { paseo }) => {
    setPaseo(paseo);
    return startPendingReview(paseo, key, mode, notes);
  });
  server.handle(draftReviewRpc, ({ key }, { paseo }) => {
    setPaseo(paseo);
    return startDraft(paseo, key);
  });

  server.handle(nonEpicViewRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    return nonEpicView();
  });
  server.handle(nonEpicTriageRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    return runTriage(paseo);
  });
  server.handle(nonEpicRetriageRpc, ({ key }, { paseo }) => retriage(paseo, key));
  server.handle(nonEpicStartRpc, ({ key }, { paseo }) => startTicket(paseo, key));
  server.handle(nonEpicHideRpc, ({ keys, hidden }) => setTicketHidden(keys, hidden));

  return () => {
    clearInterval(watcher);
    stopPoller();
    for (const remove of removers) remove();
  };
}
