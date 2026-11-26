import { useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { draftReviewRpc, listReviewsRpc, markSeenRpc, pollNowRpc, type BabysatItem, type ReviewItem } from "../shared/contracts";

const QUERY_KEY = ["orchestrator", "reviews"];
const REFRESH_MS = 60_000;

function useReviews() {
  const list = useRpc(listReviewsRpc);
  return useQuery({ queryKey: QUERY_KEY, queryFn: () => list({}), refetchInterval: REFRESH_MS });
}

function timeAgo(iso: string): string {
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

function Chip({ label, color, theme }: { label: string; color: string; theme: PluginTheme }) {
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2 }}>
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function Button({ label, onPress, theme, primary }: { label: string; onPress: () => void; theme: PluginTheme; primary?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: primary ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text style={{ color: primary ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

type Filter = "new" | "open" | "all" | "mine";

const MY_ACTION_LABEL: Record<string, string> = {
  APPROVED: "You approved",
  CHANGES_REQUESTED: "You requested changes",
  COMMENTED: "You commented",
};

function ciChip(item: BabysatItem, theme: PluginTheme): { label: string; color: string } {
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

export function ReviewsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const { data, isLoading, error, refetch, isFetching } = useReviews();
  const queryClient = useQueryClient();
  const markSeenCall = useRpc(markSeenRpc);
  const pollNow = useRpc(pollNowRpc);
  const draftCall = useRpc(draftReviewRpc);
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>("new");

  const markSeen = useMutation({
    mutationFn: (input: { keys: string[]; seen: boolean }) => markSeenCall(input),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });

  const items = useMemo(() => {
    const all = data?.items ?? [];
    if (filter === "new") return all.filter((i) => !i.seen && i.prState === "OPEN");
    if (filter === "open") return all.filter((i) => i.prState === "OPEN");
    return all;
  }, [data, filter]);

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };

  async function draft(item: ReviewItem) {
    const result = await draftCall({ key: item.key });
    toast.show(result.message, { variant: result.started ? "info" : "warning" });
    await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
  }

  function openReview(item: ReviewItem) {
    if (navigation) navigation.openAgent({ agentId: item.agentId, focusHost: navigation.supportsFocusHost || undefined });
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
          {(["new", "open", "all", "mine"] as const).map((f) => (
            <Button
              key={f}
              theme={theme}
              primary={filter === f}
              label={
                f === "new"
                  ? `New (${data?.unseen ?? 0})`
                  : f === "open"
                    ? "Open PRs"
                    : f === "all"
                      ? "All"
                      : `My PRs (${(data?.babysat ?? []).filter((b) => b.state === "OPEN").length})`
              }
              onPress={() => setFilter(f)}
            />
          ))}
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {filter === "new" && items.length > 0 ? (
            <Button theme={theme} label="Mark all seen" onPress={() => markSeen.mutate({ keys: items.map((i) => i.key), seen: true })} />
          ) : null}
          <Button theme={theme} label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
          <Button theme={theme} label="Check GitHub now" onPress={() => void checkNow()} />
        </View>
      </View>

      {data && data.agreement.compared > 0 && filter !== "mine" ? (
        <Text style={muted}>
          Reviewer agreed with your own verdict on {data.agreement.agreed} of {data.agreement.compared} PRs you reviewed.
        </Text>
      ) : null}

      {isLoading ? <Text style={muted}>Loading reviews…</Text> : null}
      {error ? <Text style={{ color: theme.colors.statusDanger }}>{(error as Error).message}</Text> : null}
      {filter === "mine" ? (
        (data?.babysat ?? []).length === 0 ? (
          <Text style={muted}>No PRs from implementer agents yet.</Text>
        ) : (
          (data?.babysat ?? []).map((b) => {
            const c = ciChip(b, theme);
            return (
              <View
                key={b.agentId}
                style={{
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: b.ciLimitReached ? theme.colors.statusDanger : theme.colors.border,
                  borderRadius: 12,
                  padding: layout.compact ? 12 : 16,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={muted}>
                      {b.repo}#{b.number}
                      {b.isDraft ? " · draft" : ""}
                    </Text>
                    <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{b.title}</Text>
                    <Text style={muted}>
                      {b.unaddressed === null ? "comments: unknown" : `${b.unaddressed} unaddressed comment${b.unaddressed === 1 ? "" : "s"}`} · updated {timeAgo(b.updatedAt)}
                    </Text>
                  </View>
                  <Chip label={c.label} color={c.color} theme={theme} />
                </View>
                <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                  {navigation ? (
                    <Button
                      theme={theme}
                      primary
                      label="Open agent"
                      onPress={() => navigation.openAgent({ agentId: b.agentId, focusHost: navigation.supportsFocusHost || undefined })}
                    />
                  ) : null}
                  <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(b.url)} />
                </View>
              </View>
            );
          })
        )
      ) : null}

      {filter !== "mine" && !isLoading && !error && items.length === 0 ? (
        <Text style={muted}>{filter === "new" ? "Nothing new. Reviews from the poller show up here." : "No reviews yet."}</Text>
      ) : null}

      {(filter === "mine" ? [] : items).map((item) => {
        const v = verdict(item, theme);
        return (
          <View
            key={item.key}
            style={{
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: item.seen ? theme.colors.border : theme.colors.accent,
              borderRadius: 12,
              padding: layout.compact ? 12 : 16,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {item.repo}#{item.number}
                  {item.prState !== "OPEN" ? ` · ${item.prState.toLowerCase()}` : ""}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{item.title}</Text>
                <Text style={muted}>
                  by @{item.author} · {item.reviewCount > 1 ? `re-reviewed (${item.reviewCount})` : "reviewed"} {timeAgo(item.at)}
                  {item.myAction ? ` · ${MY_ACTION_LABEL[item.myAction]}` : ""}
                </Text>
              </View>
              <Chip label={v.label} color={v.color} theme={theme} />
            </View>
            {item.summary ? <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{item.summary}</Text> : null}
            {item.draft ? (
              <Text
                style={{
                  fontSize: 13,
                  color: item.draft.state === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                }}
              >
                {item.draft.state === "drafting" ? "Drafting GitHub review…" : item.draft.state === "drafted" ? `Draft review on GitHub: ${item.draft.message ?? ""}` : `Draft failed: ${item.draft.message ?? ""}`}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {navigation ? <Button theme={theme} primary label="Open review" onPress={() => openReview(item)} /> : null}
              <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(item.url)} />
              {item.prState === "OPEN" && (item.reviewState === "done" || item.reviewState === "archived") && item.draft?.state !== "drafting" ? (
                item.draft?.state === "drafted" && item.draft.url ? (
                  <Button theme={theme} label="Open draft" onPress={() => void openExternalUrl(item.draft!.url!)} />
                ) : (
                  <Button theme={theme} label="Draft on GitHub" onPress={() => void draft(item)} />
                )
              ) : null}
              <Button
                theme={theme}
                label={item.seen ? "Mark unseen" : "Mark seen"}
                onPress={() => markSeen.mutate({ keys: [item.key], seen: !item.seen })}
              />
            </View>
          </View>
        );
      })}
    </ScrollView>
  );
}

export function ReviewsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { data } = useReviews();
  const unseen = data?.unseen ?? 0;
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
