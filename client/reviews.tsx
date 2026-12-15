import { screenOpenAgent, useAgentPanes, type OrchestratorPageProps } from "./agent-pane";
import { useFeature } from "./settings";
import { useRpc, type PluginScreenProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { draftReviewRpc, hideReviewsRpc, reReviewRpc, startPendingReviewRpc, listReviewsRpc, markSeenRpc, pollNowRpc, type BabysatItem, type ReviewItem } from "../shared/contracts";

const QUERY_KEY = ["orchestrator", "reviews"];
/** GitHub's merged-PR purple; readable on both light and dark surfaces. */
const MERGED_PURPLE = "#8957e5";
const REFRESH_MS = 60_000;

export function useReviews() {
  const list = useRpc(listReviewsRpc);
  return useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => list({}),
    // Poll quickly while a draft is being written so the result (or error) shows up promptly.
    refetchInterval: (q) => (q.state.data?.items.some((i) => i.draft?.state === "drafting") ? 5_000 : REFRESH_MS),
  });
}

export function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function verdict(item: ReviewItem, theme: PluginTheme): { label: string; color: string } {
  switch (item.reviewState) {
    case "reviewing":
      return { label: "Reviewing…", color: theme.colors.foregroundMuted };
    case "needs-attention":
      return { label: "Needs attention", color: theme.colors.statusWarning };
    case "missing":
      return { label: "Agent missing", color: theme.colors.foregroundMuted };
    case "not-in-paseo":
      return { label: "Repo not in Paseo", color: theme.colors.statusWarning };
    case "awaiting-input":
      return { label: "Needs your input", color: theme.colors.statusWarning };
  }
  switch (item.suggestedAction) {
    case "APPROVE":
      return { label: "Approve", color: theme.colors.statusSuccess };
    case "REQUEST_CHANGES":
      return { label: "Request changes", color: theme.colors.statusDanger };
    case "COMMENT":
      return { label: "Comment", color: theme.colors.statusWarning };
    default:
      return { label: "Done", color: theme.colors.foregroundMuted };
  }
}

export function Chip({ label, color, theme }: { label: string; color: string; theme: PluginTheme }) {
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, flexShrink: 0, alignSelf: "flex-start" }}>
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function Button({ label, onPress, theme, primary }: { label: string; onPress: () => void; theme: PluginTheme; primary?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        alignSelf: "flex-start",
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

type Filter = "new" | "open" | "all";

const MY_ACTION_LABEL: Record<string, string> = {
  APPROVED: "You approved",
  CHANGES_REQUESTED: "You requested changes",
  COMMENTED: "You commented",
};

/**
 * The most meaningful status only: your own GitHub verdict supersedes the reviewer's suggestion, and a
 * merged/closed PR supersedes both, except that "Merged"/"Closed" can sit next to your verdict.
 * In-progress states (reviewing, needs attention, repo not in Paseo) win while the PR is open.
 */
function statusChips(
  item: ReviewItem,
  suggestion: { label: string; color: string },
  theme: PluginTheme,
): Array<{ label: string; color: string }> {
  const mine = item.myAction
    ? {
        label: MY_ACTION_LABEL[item.myAction],
        color:
          item.myAction === "APPROVED"
            ? theme.colors.statusSuccess
            : item.myAction === "CHANGES_REQUESTED"
              ? theme.colors.statusDanger
              : theme.colors.foregroundMuted,
      }
    : null;
  if (item.prState === "MERGED") return [{ label: "Merged", color: MERGED_PURPLE }, ...(mine ? [mine] : [])];
  if (item.prState === "CLOSED") return [{ label: "Closed", color: theme.colors.foregroundMuted }, ...(mine ? [mine] : [])];
  if (item.isDraft) return [{ label: "Draft", color: theme.colors.foregroundMuted }, ...(mine ? [mine] : [])];
  const inProgress = ["reviewing", "needs-attention", "not-in-paseo", "awaiting-input"].includes(item.reviewState);
  if (inProgress) return [suggestion];
  return [mine ?? suggestion];
}

/** Non-zero finding counts next to the verdict, so many cards scan at a glance. */
function findingChips(item: ReviewItem, theme: PluginTheme): Array<{ label: string; color: string }> {
  if (!item.findings || item.reviewState === "reviewing") return [];
  const chips: Array<{ label: string; color: string }> = [];
  for (const [severity, color] of [
    ["blocker", theme.colors.statusDanger],
    ["major", theme.colors.statusWarning],
    ["minor", theme.colors.foregroundMuted],
    ["question", theme.colors.foregroundMuted],
  ] as const) {
    const count = item.findings[severity];
    if (count > 0) chips.push({ label: `${count} ${severity}`, color });
  }
  return chips;
}

/** First sentence of the review summary, so a wall of text can't bury the next PR. */
function shortSummary(summary: string): string {
  // A cut shorter than 8 chars ("**1." from a bolded numbered label) is a fragment, not a sentence.
  const sentence = summary.match(/^.{8,}?[.!?:](?:\s|$)/s)?.[0] ?? summary;
  const text = sentence.trim() || summary;
  return text.length > 200 ? `${text.slice(0, 197)}…` : text;
}

type Agreement = { compared: number; agreed: number; monthly: Array<{ month: string; compared: number; agreed: number }> };

/** How often the reviewer's suggestion matched your own submitted verdict, all time and month over month. */
function AgreementCard({ agreement, theme }: { agreement: Agreement; theme: PluginTheme }) {
  const pct = (c: { agreed: number; compared: number }) => (c.compared ? Math.round((c.agreed / c.compared) * 100) : null);
  const overall = pct(agreement);
  const color =
    overall === null ? theme.colors.foregroundMuted : overall >= 80 ? theme.colors.statusSuccess : overall >= 60 ? theme.colors.statusWarning : theme.colors.statusDanger;
  const months = agreement.monthly.filter((m) => m.compared > 0);
  const cur = months.at(-1);
  const prev = months.at(-2);
  const curPct = cur ? pct(cur) : null;
  const prevPct = prev ? pct(prev) : null;
  const trend = curPct === null || prevPct === null ? null : curPct > prevPct ? "▲" : curPct < prevPct ? "▼" : "→";
  const label = (month: string) => new Date(`${month}-01T00:00:00`).toLocaleDateString(undefined, { month: "short" });
  return (
    <View style={{ backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, padding: 12, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {overall !== null ? <Chip label={`${overall}%`} color={color} theme={theme} /> : null}
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>Reviewer agrees with your verdicts</Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        {agreement.agreed} of {agreement.compared} PRs where you both submitted a review
        {cur && curPct !== null ? ` · ${label(cur.month)} ${curPct}% (${cur.agreed}/${cur.compared})` : ""}
        {prev && prevPct !== null && trend ? ` ${trend} ${label(prev.month)} ${prevPct}% (${prev.agreed}/${prev.compared})` : ""}
      </Text>
    </View>
  );
}

export function ciChip(item: BabysatItem, theme: PluginTheme): { label: string; color: string } {
  if (item.state !== "OPEN") return { label: item.state.toLowerCase(), color: theme.colors.foregroundMuted };
  if (item.ciLimitReached) return { label: "CI limit: needs you", color: theme.colors.statusDanger };
  switch (item.ci) {
    case "SUCCESS":
      return { label: "CI green", color: theme.colors.statusSuccess };
    case "FAILURE":
      return { label: `CI failing (${item.ciFixAttempts} fix${item.ciFixAttempts === 1 ? "" : "es"})`, color: theme.colors.statusDanger };
    case "PENDING":
      return { label: "CI running", color: theme.colors.statusWarning };
    default:
      return { label: "No checks", color: theme.colors.foregroundMuted };
  }
}

/**
 * Priority tiers: what needs the user first, not what was reviewed last.
 * 0 stuck (needs you) · 1 waiting to start · 2 stale review (new commits) · 3 unread verdict ·
 * 4 open, nothing to do · 5 draft · 6 merged/closed.
 */
function tier(item: ReviewItem): number {
  if (item.prState !== "OPEN") return 6;
  if (item.reviewState === "needs-attention" || item.reviewState === "awaiting-input") return 0;
  if (item.reviewState === "not-in-paseo") return 1;
  if (item.isDraft) return 5;
  if (item.newCommits) return 2;
  if (!item.seen) return 3;
  return 4;
}

/** Within a tier: blockers and change requests first, approvals and no-findings last. */
function severityRank(item: ReviewItem): number {
  if (item.findings && item.findings.blocker > 0) return 0;
  if (item.suggestedAction === "REQUEST_CHANGES") return 1;
  if (item.suggestedAction === "COMMENT") return 2;
  return 3;
}

function comparePriority(a: ReviewItem, b: ReviewItem): number {
  return tier(a) - tier(b) || severityRank(a) - severityRank(b) || b.at.localeCompare(a.at);
}

/** The PR reviews page as a full-page screen. "Open review" navigates to the agent. */
export function ReviewsScreen({ theme, layout, navigation }: PluginScreenProps) {
  return <ReviewsPage theme={theme} layout={layout} openAgent={screenOpenAgent(navigation)} />;
}

/** The PR reviews page as a workspace panel: "Open review" splits an agent chat pane beside it. */
export function ReviewsPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const panes = useAgentPanes(workspaceId, tab.id);
  return <ReviewsPage theme={theme} layout={layout} openAgent={panes.toggle} openAgentIds={panes.openIds} />;
}

function ReviewsPage({ theme, layout, openAgent, openAgentIds }: OrchestratorPageProps) {
  const { data, isLoading, error, refetch, isFetching } = useReviews();
  const queryClient = useQueryClient();
  const markSeenCall = useRpc(markSeenRpc);
  const pollNow = useRpc(pollNowRpc);
  const draftCall = useRpc(draftReviewRpc);
  const reReviewCall = useRpc(reReviewRpc);
  const startPendingCall = useRpc(startPendingReviewRpc);
  const [startingKey, setStartingKey] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  /** Card whose summary is expanded to its full text (tap the summary to toggle). */
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  async function startPending(item: ReviewItem, mode: "add-repo" | "diff-only" | "start") {
    setStartingKey(item.key);
    try {
      const result = await startPendingCall({ key: item.key, mode, notes: notes[item.key] });
      toast.show(result.message, { variant: result.started ? "success" : "warning" });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setStartingKey(null);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>("new");

  const markSeen = useMutation({
    mutationFn: (input: { keys: string[]; seen: boolean }) => markSeenCall(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  const hideCall = useRpc(hideReviewsRpc);
  const hide = useMutation({
    mutationFn: (input: { keys: string[]; hidden: boolean }) => hideCall(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  const [showOlder, setShowOlder] = useState(false);

  const { items, olderCount } = useMemo(() => {
    const all = data?.items ?? [];
    if (filter === "new")
      return {
        items: all.filter((i) => !i.seen && !i.hidden && i.prState === "OPEN" && !i.isDraft).sort(comparePriority),
        olderCount: 0,
      };
    if (filter === "open") return { items: all.filter((i) => !i.hidden && i.prState === "OPEN").sort(comparePriority), olderCount: 0 };
    // All: hidden cards and PRs closed more than N days ago stay out unless "Show older" is on.
    const cutoff = Date.now() - (data?.allTabClosedDays ?? 5) * 24 * 60 * 60 * 1000;
    const isOld = (i: ReviewItem) => i.prState !== "OPEN" && !!i.closedAt && new Date(i.closedAt).getTime() < cutoff;
    const tucked = all.filter((i) => i.hidden || isOld(i));
    return { items: (showOlder ? all : all.filter((i) => !tucked.includes(i))).sort(comparePriority), olderCount: tucked.length };
  }, [data, filter, showOlder]);
  const closedVisible = items.filter((i) => (i.prState === "MERGED" || i.prState === "CLOSED") && !i.hidden);

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };

  async function draft(item: ReviewItem) {
    const result = await draftCall({ key: item.key });
    toast.show(result.message, { variant: result.started ? "info" : "warning" });
    await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  }

  async function reReview(item: ReviewItem, mode: "full" | "incremental") {
    setStartingKey(`${item.key}:${mode}`);
    try {
      const result = await reReviewCall({ key: item.key, mode });
      toast.show(result.message, { variant: result.started ? "success" : "warning" });
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setStartingKey(null);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  function openReview(item: ReviewItem) {
    if (openAgent) openAgent(item.agentId);
    if (!item.seen) markSeen.mutate({ keys: [item.key], seen: true });
  }

  async function checkNow() {
    const result = await pollNow({});
    toast.show(result.message, { variant: result.started > 0 ? "success" : "default" });
    await refetch();
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 8, alignItems: layout.compact ? "stretch" : "center" }}>
        <View style={{ flexDirection: "row", gap: 6, flex: 1 }}>
          {(["new", "open", "all"] as const).map((f) => (
            <Button
              key={f}
              theme={theme}
              primary={filter === f}
              label={f === "new" ? `New (${data?.unseen ?? 0})` : f === "open" ? "Open on GitHub" : "All"}
              onPress={() => setFilter(f)}
            />
          ))}
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {filter === "new" && items.length > 0 ? (
            <Button theme={theme} label="Mark all seen" onPress={() => markSeen.mutate({ keys: items.map((i) => i.key), seen: true })} />
          ) : null}
          {filter === "all" && closedVisible.length > 0 ? (
            <Button
              theme={theme}
              label={`Clear closed (${closedVisible.length})`}
              onPress={() => hide.mutate({ keys: closedVisible.map((i) => i.key), hidden: true })}
            />
          ) : null}
          <Button theme={theme} label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
          <Button theme={theme} label="Check GitHub now" onPress={() => void checkNow()} />
        </View>
      </View>

      {data && data.agreement.compared > 0 ? <AgreementCard agreement={data.agreement} theme={theme} /> : null}

      {isLoading ? <Text style={muted}>Loading reviews…</Text> : null}
      {error ? <Text style={{ color: theme.colors.statusDanger }}>{(error as Error).message}</Text> : null}
      {!isLoading && !error && items.length === 0 ? (
        <Text style={muted}>{filter === "new" ? "Nothing new. Reviews from the poller show up here." : "No reviews yet."}</Text>
      ) : null}

      {items.map((item) => {
        const v = verdict(item, theme);
        const merged = item.prState === "MERGED";
        const closed = item.prState === "CLOSED";
        const approved = !merged && !closed && !item.isDraft && item.myAction === "APPROVED";
        const chips = statusChips(item, v, theme);
        return (
          <View
            key={item.key}
            style={{
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: merged
                ? MERGED_PURPLE
                : item.isDraft
                  ? theme.colors.foregroundMuted
                  : approved
                  ? theme.colors.statusSuccess
                  : !item.seen && !closed
                    ? theme.colors.accent
                    : theme.colors.border,
              borderLeftWidth: merged || approved || item.isDraft ? 4 : 1,
              opacity: closed ? 0.7 : 1,
              borderRadius: 12,
              padding: layout.compact ? 12 : 16,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {item.repo}#{item.number}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{item.title}</Text>
                <Text style={muted}>
                  by @{item.author} · {item.reviewCount > 1 ? `re-reviewed (${item.reviewCount})` : "reviewed"} {timeAgo(item.at)}
                </Text>
              </View>
              <View style={{ gap: 4, alignItems: "flex-end" }}>
                {chips.map((c) => (
                  <Chip key={c.label} label={c.label} color={c.color} theme={theme} />
                ))}
                {findingChips(item, theme).map((c) => (
                  <Chip key={`f-${c.label}`} label={c.label} color={c.color} theme={theme} />
                ))}
                {item.newCommits && !item.isDraft ? <Chip label="New commits" color={theme.colors.statusWarning} theme={theme} /> : null}
              </View>
            </View>
            {item.summary ? (
              <Text
                style={{ color: theme.colors.foreground, fontSize: 14 }}
                onPress={() => setExpandedKey((k) => (k === item.key ? null : item.key))}
              >
                {expandedKey === item.key ? item.summary : shortSummary(item.summary)}
              </Text>
            ) : null}
            {item.reviewState === "awaiting-input" ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>
                  Bot PR where you are requested personally. Add anything the reviewer should know, then start the review.
                </Text>
                <TextInput
                  value={notes[item.key] ?? ""}
                  onChangeText={(text) => setNotes((n) => ({ ...n, [item.key]: text }))}
                  placeholder="What should the reviewer focus on or know? (optional)"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  style={{
                    minHeight: 64,
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    textAlignVertical: "top",
                  }}
                />
              </View>
            ) : null}
            {item.reviewState === "not-in-paseo" ? (
              <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>
                {item.repo} is not a Paseo project, so no reviewer was started.{" "}
                {item.localClone ? "A clone already exists in ~/Documents/repositories." : "It will be cloned into ~/Documents/repositories."}
              </Text>
            ) : null}
            {item.draft ? (
              <Text
                style={{
                  fontSize: 13,
                  color: item.draft.state === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                }}
              >
                {item.draft.state === "drafting" ? "Drafting GitHub review… (usually 1–3 minutes)" : item.draft.state === "drafted" ? `Draft review on GitHub: ${item.draft.message ?? ""}` : `Draft failed: ${item.draft.message ?? ""}`}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {item.reviewState === "awaiting-input" ? (
                <Button
                  theme={theme}
                  primary
                  label={startingKey === item.key ? "Starting…" : "Start review"}
                  onPress={() => void startPending(item, "start")}
                />
              ) : item.reviewState === "not-in-paseo" ? (
                <>
                  <Button
                    theme={theme}
                    primary
                    label={startingKey === item.key ? "Starting…" : item.localClone ? "Add to Paseo & review" : "Clone, add & review"}
                    onPress={() => void startPending(item, "add-repo")}
                  />
                  <Button theme={theme} label="Review diff only" onPress={() => void startPending(item, "diff-only")} />
                </>
              ) : openAgent ? (
                <Button
                  theme={theme}
                  primary
                  label={openAgentIds?.includes(item.agentId) ? "Close agent" : "Open review"}
                  onPress={() => openReview(item)}
                />
              ) : null}
              {item.prState === "OPEN" && !item.isDraft && item.reviewCount > 0 && !["reviewing", "needs-attention", "not-in-paseo", "awaiting-input"].includes(item.reviewState) ? (
                <>
                  {item.newCommits ? (
                    <Button
                      theme={theme}
                      label={startingKey === `${item.key}:incremental` ? "Starting…" : "Re-review new commits"}
                      onPress={() => void reReview(item, "incremental")}
                    />
                  ) : null}
                  <Button
                    theme={theme}
                    label={startingKey === `${item.key}:full` ? "Starting…" : "Re-review full PR"}
                    onPress={() => void reReview(item, "full")}
                  />
                </>
              ) : null}
              <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(item.url)} />
              {item.prState === "OPEN" && (item.reviewState === "done" || item.reviewState === "archived") && item.draft?.state !== "drafting" ? (
                <>
                  {item.draft?.state === "drafted" && item.draft.url ? (
                    <Button theme={theme} label="Open draft" onPress={() => void openExternalUrl(item.draft!.url!)} />
                  ) : null}
                  <Button
                    theme={theme}
                    label={item.draft?.state === "drafted" ? "Redraft on GitHub" : item.draft?.state === "failed" ? "Retry draft" : "Draft on GitHub"}
                    onPress={() => void draft(item)}
                  />
                </>
              ) : null}
              <Button
                theme={theme}
                label={item.seen ? "Mark unseen" : "Mark seen"}
                onPress={() => markSeen.mutate({ keys: [item.key], seen: !item.seen })}
              />
              <Button
                theme={theme}
                label={item.hidden ? "Unhide" : "Hide"}
                onPress={() => hide.mutate({ keys: [item.key], hidden: !item.hidden })}
              />
            </View>
          </View>
        );
      })}
      {filter === "all" && olderCount > 0 ? (
        <View style={{ alignItems: "center" }}>
          <Button
            theme={theme}
            label={showOlder ? "Hide older and hidden" : `Show older and hidden (${olderCount})`}
            onPress={() => setShowOlder((v) => !v)}
          />
        </View>
      ) : null}
    </ScrollView>
  );
}

export function ReviewsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const enabled = useFeature("prReviews");
  const { data } = useReviews();
  const unseen = data?.unseen ?? 0;
  if (!enabled) return null;
  return (
    <SidebarRow
      icon="GitPullRequest"
      active={currentScreen?.screenId === "reviews"}
      onPress={() => openScreen({ screenId: "reviews" })}
      trailing={
        unseen > 0 ? (
          <View style={{ backgroundColor: theme.colors.accent, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{unseen}</Text>
          </View>
        ) : undefined
      }
    />
  );
}
