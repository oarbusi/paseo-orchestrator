import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MyPrsScreen, MyPrsSidebarItem } from "./client/my-prs";
import { ReviewsScreen, ReviewsSidebarItem } from "./client/reviews";
import { babysitStartRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({ id: "reviews", title: "PR reviews", Component: ReviewsScreen });
  const removeSidebar = client.addSidebarHeaderItem({ id: "reviews", title: "PR reviews", Component: ReviewsSidebarItem });
  const removeMyPrsScreen = client.addScreen({ id: "my-prs", title: "My PRs", Component: MyPrsScreen });
  const removeMyPrsSidebar = client.addSidebarHeaderItem({ id: "my-prs", title: "My PRs", Component: MyPrsSidebarItem });
  const removeBabysitItem = client.addCommandCenterItem({
    id: "babysit-pr",
    title: "Orchestrator: babysit a PR…",
    icon: "GitBranch",
    keywords: ["babysit", "pr", "ci", "comments", "orchestrator", "my prs"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "my-prs" });
    },
  });
  const removeReviewsItem = client.addCommandCenterItem({
    id: "open-reviews",
    title: "Orchestrator: open PR reviews",
    icon: "GitPullRequest",
    keywords: ["review", "pr", "orchestrator"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "reviews" });
    },
  });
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
  const removeSlash = client.addSlashCommand({
    name: "babysit",
    description: "Babysit one of your PRs: worktree + agent that plans first, then fixes CI and answers comments",
    argumentHint: "<github-pr-url>",
    context: "workspace",
    async onSubmit({ args, rpc, openScreen }) {
      const result = await rpc(babysitStartRpc, { url: args });
      if (!result.started) throw new Error(result.message);
      openScreen({ screenId: "my-prs" });
    },
  });
  return () => {
    removeMyPrsScreen();
    removeMyPrsSidebar();
    removeBabysitItem();
    removeReviewsItem();
    removeSlash();
    removeScreen();
    removeSidebar();
    removeReview();
    removePoll();
  };
}
