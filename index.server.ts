import type { PluginServerContext } from "@getpaseo/plugin/server";
import { pollOnce, reReviewNow, startPendingReview, startPoller } from "./server/poller";
import { registerReviewLoop, reviewNow } from "./server/review-loop";
import { getPaseo, setPaseo } from "./server/runtime";
import { feature, initSettings } from "./server/settings";
import { refreshBabysat } from "./server/babysit";
import { WATCH_INTERVAL_MS } from "./server/config";
import { ensureScripts } from "./server/scripts";
import { registerJiraMcpHooks } from "./server/jira-mcp";
import { listReviews, markSeen, setHidden } from "./server/reviews";
import { nonEpicHideRpc, nonEpicRetriageRpc, nonEpicStartRpc, nonEpicTriageRpc, nonEpicViewRpc, hideReviewsRpc, babysitCandidatesRpc, babysitStartRpc, draftReviewRpc, reReviewRpc, startPendingReviewRpc, listReviewsRpc, markSeenRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";
import { startDraft } from "./server/drafts";
import { nonEpicView, retriage, runTriage, setTicketHidden, startTicket } from "./server/nonepic";
import { registerNonEpicHooks } from "./server/nonepic-hooks";
import { registerOncallHooks } from "./server/oncall/hooks";
import { oncallView } from "./server/oncall/view";
import {
  addCover, approveAndMerge, approveAndMergeAllSafe, askForInfo, draftWeeklySummary, linkCloudpD, oncallTick, pickTicket, postReply,
  removeCover, runJob, setWeek, startFix, startRepro, syncOncall, toggleDuty, unpickTicket, startSecurityFix, dismissSecurityAlert,
} from "./server/oncall/core";
import {
  oncallAskInfoRpc, oncallCoverRpc, oncallDutyRpc, oncallLinkCloudpRpc, oncallMergeAllRpc, oncallMergeRpc, oncallPickRpc, oncallPostReplyRpc, oncallRunJobRpc,
  oncallStartFixRpc, oncallStartReproRpc, oncallSyncRpc, oncallSecurityFixRpc, oncallDismissAlertRpc, oncallUncoverRpc, oncallUnpickRpc, oncallViewRpc, oncallWeekRpc, oncallWeeklyRpc,
} from "./shared/contracts";
import { adoptPr, babysitCandidates } from "./server/babysit";
import { backfillPaseoWorktrees, registerWorktreeSkills } from "./server/worktree-skills";
import { registerDocsHooks } from "./server/docs/hooks";
import { registerConsultHooks } from "./server/consult";
import { discardReplyDraft, listReplies, postReplyDraft } from "./server/replies";
import { repliesDiscardRpc, repliesListRpc, repliesPostRpc } from "./shared/contracts";
import { createDoc, processComments, publishDoc, pullDoc, dismissFinding, draftDiff, draftHistory, readDraft, resumeDoc, resumeQueues, reviseDoc, setDocHidden, stopDoc } from "./server/docs/pipeline";
import { docsList } from "./server/docs/view";
import { docsCommentsRpc, docsPublishRpc, docsPullRpc, docsCreateRpc, docsDiffRpc, docsDismissRpc, docsDraftRpc, docsHideRpc, docsListRpc, docsResumeRpc, docsReviseRpc, docsStopRpc } from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  void ensureScripts().catch((error) => console.error("[orchestrator] installing scripts failed:", error));

  const stopSettings = initSettings(server);
  const removers = [...registerReviewLoop(server), ...registerWorktreeSkills(server), ...registerNonEpicHooks(server), ...registerOncallHooks(server), ...registerDocsHooks(server), ...registerConsultHooks(server), ...registerJiraMcpHooks(server)];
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
  server.handle(reReviewRpc, ({ key, mode }, { paseo }) => reReviewNow(paseo, key, mode));

  server.handle(nonEpicViewRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    return nonEpicView();
  });
  server.handle(nonEpicTriageRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    if (!feature("nonEpic")) return { started: false, message: "The Non-epic page is turned off in the plugin settings." };
    return runTriage(paseo);
  });
  server.handle(nonEpicRetriageRpc, ({ key }, { paseo }) => retriage(paseo, key));
  server.handle(nonEpicStartRpc, ({ key, mode }, { paseo }) => startTicket(paseo, key, mode));
  server.handle(nonEpicHideRpc, ({ keys, hidden }) => setTicketHidden(keys, hidden));

  // On-call: sync the HELP queue + dashboard every 30 minutes while on call (checked every 5).
  const oncallTimer = setInterval(() => {
    const paseo = getPaseo();
    if (paseo) void oncallTick(paseo).catch((e) => console.error("[oncall] tick:", e));
  }, 5 * 60 * 1000);
  const withPaseo = <T,>(fn: (paseo: import("@getpaseo/client").PaseoApi) => Promise<T>) => (_input: unknown, { paseo }: { paseo: import("@getpaseo/client").PaseoApi }) => {
    setPaseo(paseo);
    return fn(paseo);
  };
  server.handle(oncallViewRpc, withPaseo((p) => oncallView(p)));
  server.handle(oncallSyncRpc, withPaseo(async (p) => (feature("oncall") ? syncOncall(p, { force: true }) : { ok: false, message: "On-call is turned off in the plugin settings." })));
  server.handle(oncallWeekRpc, ({ on }) => setWeek(on));
  server.handle(oncallCoverRpc, ({ day }) => addCover(day));
  server.handle(oncallUncoverRpc, ({ from }) => removeCover(from));
  server.handle(oncallPickRpc, ({ key }, { paseo }) => pickTicket(paseo, key));
  server.handle(oncallUnpickRpc, ({ key }) => unpickTicket(key));
  server.handle(oncallRunJobRpc, (input, { paseo }) => runJob(paseo, input));
  server.handle(oncallPostReplyRpc, ({ jobId, body }) => postReply(jobId, body));
  server.handle(oncallStartFixRpc, ({ jobId }, { paseo }) => startFix(paseo, jobId));
  server.handle(oncallStartReproRpc, ({ jobId }, { paseo }) => startRepro(paseo, jobId));
  server.handle(oncallAskInfoRpc, ({ jobId, body }) => askForInfo(jobId, body));
  server.handle(oncallLinkCloudpRpc, ({ jobId }) => linkCloudpD(jobId));
  server.handle(oncallSecurityFixRpc, ({ jobId, mode }, { paseo }) => {
    setPaseo(paseo);
    return startSecurityFix(paseo, jobId, mode);
  });
  server.handle(oncallDismissAlertRpc, ({ jobId, comment }) => dismissSecurityAlert(jobId, comment));
  server.handle(oncallMergeRpc, ({ url }) => approveAndMerge(url));
  server.handle(oncallMergeAllRpc, () => approveAndMergeAllSafe());
  server.handle(oncallDutyRpc, ({ index, done }) => toggleDuty(index, done));
  server.handle(oncallWeeklyRpc, withPaseo((p) => draftWeeklySummary(p)));

  server.handle(repliesListRpc, () => listReplies());
  server.handle(repliesPostRpc, ({ id, body }) => postReplyDraft(id, body));
  server.handle(repliesDiscardRpc, ({ id }) => discardReplyDraft(id));
  server.handle(docsListRpc, (_input, { paseo }) => {
    setPaseo(paseo);
    // The page polls this: a queue left waiting on an idle doc (a reload lost the run) restarts here.
    void resumeQueues(paseo).catch((error) => console.error("[docs] resuming queues failed:", error));
    return docsList();
  });
  server.handle(docsCreateRpc, (input, { paseo }) => {
    setPaseo(paseo);
    if (!feature("docs")) return { ok: false, message: "The Docs page is turned off in the plugin settings." };
    return createDoc(paseo, input);
  });
  server.handle(docsResumeRpc, ({ slug }, { paseo }) => resumeDoc(paseo, slug));
  server.handle(docsStopRpc, ({ slug }, { paseo }) => stopDoc(paseo, slug));
  server.handle(docsHideRpc, ({ slug, hidden }) => setDocHidden(slug, hidden));
  server.handle(docsDismissRpc, ({ slug, id }) => dismissFinding(slug, id));
  server.handle(docsDraftRpc, async ({ slug }) => ({ markdown: await readDraft(slug), history: await draftHistory(slug) }));
  server.handle(docsDiffRpc, async ({ slug, commit }) => ({ diff: await draftDiff(slug, commit) }));
  server.handle(docsPublishRpc, ({ slug }, { paseo }) => {
    setPaseo(paseo);
    return publishDoc(paseo, slug);
  });
  server.handle(docsCommentsRpc, ({ slug }, { paseo }) => {
    setPaseo(paseo);
    return processComments(paseo, slug);
  });
  server.handle(docsPullRpc, ({ slug }, { paseo }) => {
    setPaseo(paseo);
    return pullDoc(paseo, slug);
  });
  server.handle(docsReviseRpc, ({ slug, instruction, findingId }, { paseo }) => {
    setPaseo(paseo);
    return reviseDoc(paseo, slug, { instruction, findingId });
  });

  return () => {
    stopSettings();
    clearInterval(oncallTimer);
    clearInterval(watcher);
    stopPoller();
    for (const remove of removers) remove();
  };
}
