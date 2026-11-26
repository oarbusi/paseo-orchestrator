import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ReviewsScreen, ReviewsSidebarItem } from "./client/reviews";
import { pollNowRpc, reviewNowRpc } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({ id: "reviews", title: "PR reviews", Component: ReviewsScreen });
  const removeSidebar = client.addSidebarHeaderItem({ id: "reviews", title: "PR reviews", Component: ReviewsSidebarItem });
  const removeReview = client.addCommandCenterItem({
    id: "review-now",
    title: "Orchestrator: run automated review now",
    icon: "Microscope",
    keywords: ["review", "orchestrator", "reviewer"],
    context: "agent",
    async onSelect({ rpc, agent }) {
      const result = await rpc(reviewNowRpc, { agentId: agent.id });
      if (!result.started) throw new Error(result.message);
    },
  });
  const removePoll = client.addCommandCenterItem({
    id: "poll-now",
    title: "Orchestrator: check review-requested PRs now",
    icon: "GitPullRequest",
    keywords: ["review", "pr", "poll", "orchestrator"],
    context: "global",
    async onSelect({ rpc }) {
      await rpc(pollNowRpc, {});
    },
  });
  return () => {
    removeScreen();
    removeSidebar();
    removeReview();
    removePoll();
  };
}
