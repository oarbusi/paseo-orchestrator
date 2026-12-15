import type { PluginClientContext } from "@getpaseo/plugin/client";
import { MyPrsScreen, MyPrsPanel, MyPrsSidebarItem } from "./client/my-prs";
import { NonEpicScreen, NonEpicPanel, NonEpicSidebarItem } from "./client/nonepic";
import { OncallScreen, OncallPanel, OncallSidebarItem } from "./client/oncall";
import { ReviewsScreen, ReviewsPanel, ReviewsSidebarItem } from "./client/reviews";
import { OrchestratorSettings } from "./client/settings";
import { DocsScreen, DocsPanel, DocsSidebarItem } from "./client/docs";
import { babysitStartRpc, nonEpicTriageRpc, pollNowRpc, reviewNowRpc } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({ id: "settings", title: "Orchestrator", icon: "Settings", Component: OrchestratorSettings });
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
  const removeNonEpicScreen = client.addScreen({ id: "non-epic", title: "Non-epic", Component: NonEpicScreen });
  const removeNonEpicSidebar = client.addSidebarHeaderItem({ id: "non-epic", title: "Non-epic", Component: NonEpicSidebarItem });
  const removeNonEpicItem = client.addCommandCenterItem({
    id: "non-epic",
    title: "Orchestrator: non-epic tickets",
    icon: "ListTodo",
    keywords: ["jira", "non-epic", "triage", "tickets", "ready for work", "orchestrator"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "non-epic" });
    },
  });
  const removeNonEpicSlash = client.addSlashCommand({
    name: "non-epic",
    description: "Pull the top non-epic Ready for Work tickets from Jira and triage them",
    argumentHint: "",
    context: "workspace",
    async onSubmit({ rpc, openScreen }) {
      const result = await rpc(nonEpicTriageRpc, {});
      if (!result.started) throw new Error(result.message);
      openScreen({ screenId: "non-epic" });
    },
  });
  const removeOncallScreen = client.addScreen({ id: "oncall", title: "On-call", Component: OncallScreen });
  const removeOncallSidebar = client.addSidebarHeaderItem({ id: "oncall", title: "On-call", Component: OncallSidebarItem });
  const removeOncallItem = client.addCommandCenterItem({
    id: "oncall",
    title: "Orchestrator: on-call (HELP)",
    icon: "Siren",
    keywords: ["oncall", "on-call", "help", "rota", "dashboard", "orchestrator"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "oncall" });
    },
  });
  const removeDocsScreen = client.addScreen({ id: "docs", title: "Docs", Component: DocsScreen });
  const removeDocsSidebar = client.addSidebarHeaderItem({ id: "docs", title: "Docs", Component: DocsSidebarItem });
  const removeDocsItem = client.addCommandCenterItem({
    id: "docs",
    title: "Orchestrator: docs (writing loop)",
    icon: "FileText",
    keywords: ["docs", "doc", "write", "writing", "design", "scope", "tech design", "orchestrator"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "docs" });
    },
  });
  // Page panels: each orchestrator page can also live as a tab beside a session, so the page and
  // an agent chat are visible at the same time. The chat pane only opens from the page's buttons.
  const removeReviewsPanel = client.addWorkspacePanel({ id: "reviews", title: "PR reviews", icon: "GitPullRequest", Component: ReviewsPanel });
  const removeMyPrsPanel = client.addWorkspacePanel({ id: "my-prs", title: "My PRs", icon: "GitBranch", Component: MyPrsPanel });
  const removeOncallPanel = client.addWorkspacePanel({ id: "oncall", title: "On-call", icon: "Siren", Component: OncallPanel });
  const removeNonEpicPanel = client.addWorkspacePanel({ id: "non-epic", title: "Non-epic", icon: "ListTodo", Component: NonEpicPanel });
  const removeDocsPanel = client.addWorkspacePanel({ id: "docs", title: "Docs", icon: "FileText", Component: DocsPanel });
  const removePaneItems = [
    { id: "reviews", title: "Orchestrator: PR reviews pane", icon: "Columns2", keywords: ["review", "pr", "pane", "orchestrator"] },
    { id: "my-prs", title: "Orchestrator: My PRs pane", icon: "Columns2", keywords: ["babysit", "pr", "pane", "orchestrator"] },
    { id: "oncall", title: "Orchestrator: on-call pane", icon: "Columns2", keywords: ["oncall", "help", "pane", "orchestrator"] },
    { id: "non-epic", title: "Orchestrator: non-epic pane", icon: "Columns2", keywords: ["jira", "triage", "pane", "orchestrator"] },
    { id: "docs", title: "Orchestrator: docs pane", icon: "Columns2", keywords: ["docs", "writing", "pane", "orchestrator"] },
  ].map((page) =>
    client.addCommandCenterItem({
      id: `open-${page.id}-pane`,
      title: page.title,
      icon: page.icon,
      keywords: page.keywords,
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: page.id });
      },
    }),
  );
  return () => {
    for (const remove of removePaneItems) remove();
    removeReviewsPanel();
    removeMyPrsPanel();
    removeOncallPanel();
    removeNonEpicPanel();
    removeDocsPanel();
    removeDocsScreen();
    removeDocsSidebar();
    removeDocsItem();
    removeSettings();
    removeOncallScreen();
    removeOncallSidebar();
    removeOncallItem();
    removeNonEpicScreen();
    removeNonEpicSidebar();
    removeNonEpicItem();
    removeNonEpicSlash();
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
