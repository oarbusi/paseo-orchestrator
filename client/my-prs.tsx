import { screenOpenAgent, useAgentPanes, type OrchestratorPageProps } from "./agent-pane";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Markdown, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { babysitCandidatesRpc, babysitStartRpc, repliesDiscardRpc, repliesListRpc, repliesPostRpc, type BabysatItem, type BabysitCandidate } from "../shared/contracts";
import { Button, Chip, ciChip, timeAgo, useReviews } from "./reviews";

const CANDIDATES_KEY = ["orchestrator", "babysit-candidates"];

const REPLIES_KEY = ["orchestrator", "replies"];

export function useReplies() {
  const list = useRpc(repliesListRpc);
  return useQuery({ queryKey: REPLIES_KEY, queryFn: () => list({}), refetchInterval: 60_000 });
}

function useCandidates() {
  const list = useRpc(babysitCandidatesRpc);
  return useQuery({ queryKey: CANDIDATES_KEY, queryFn: () => list({}), refetchInterval: 5 * 60_000 });
}

/** A babysat PR needs the user when CI hit the fix limit or is failing. */
function needsYou(b: BabysatItem): boolean {
  return b.state === "OPEN" && (b.ciLimitReached || b.ci === "FAILURE");
}

interface Row {
  url: string;
  repo: string;
  number: number;
  title: string;
  isDraft: boolean;
  candidate?: BabysitCandidate;
  babysat?: BabysatItem;
}

/** The My PRs page as a full-page screen. "Open agent" navigates to the babysitter. */
export function MyPrsScreen({ theme, layout, navigation }: PluginScreenProps) {
  return <MyPrsPage theme={theme} layout={layout} openAgent={screenOpenAgent(navigation)} />;
}

/** The My PRs page as a workspace panel: "Open agent" splits an agent chat pane beside it. */
export function MyPrsPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const panes = useAgentPanes(workspaceId, tab.id);
  return <MyPrsPage theme={theme} layout={layout} openAgent={panes.toggle} openAgentIds={panes.openIds} />;
}

function MyPrsPage({ theme, layout, openAgent, openAgentIds }: OrchestratorPageProps) {
  const reviews = useReviews();
  const candidates = useCandidates();
  const startCall = useRpc(babysitStartRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [starting, setStarting] = useState<string | null>(null);
  const replies = useReplies();
  const postCall = useRpc(repliesPostRpc);
  const discardCall = useRpc(repliesDiscardRpc);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [showHandled, setShowHandled] = useState(false);

  async function replyAction(id: string, fn: () => Promise<{ ok: boolean; message: string }>) {
    setBusy(id);
    try {
      const r = await fn();
      toast.show(r.message, { variant: r.ok ? "success" : "warning" });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
      await queryClient.invalidateQueries({ queryKey: REPLIES_KEY });
    }
  }

  const rows = useMemo<Row[]>(() => {
    const babysat = (reviews.data?.babysat ?? []).filter((b) => b.state === "OPEN");
    const byUrl = new Map<string, Row>();
    for (const c of candidates.data?.items ?? []) {
      byUrl.set(c.url, { url: c.url, repo: c.repo, number: c.number, title: c.title, isDraft: c.isDraft, candidate: c });
    }
    for (const b of babysat) {
      const row = byUrl.get(b.url) ?? { url: b.url, repo: b.repo, number: b.number, title: b.title, isDraft: b.isDraft };
      byUrl.set(b.url, { ...row, babysat: b });
    }
    // Needs-you first, then babysat, then the rest.
    const rank = (r: Row) => (r.babysat && needsYou(r.babysat) ? 0 : r.babysat ? 1 : 2);
    return [...byUrl.values()].sort((a, b) => rank(a) - rank(b));
  }, [reviews.data, candidates.data]);

  async function babysit(target: string) {
    setStarting(target);
    try {
      const result = await startCall({ url: target });
      toast.show(result.message, { variant: result.started ? "success" : "warning" });
      if (result.started) {
        setUrl("");
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: CANDIDATES_KEY }),
          queryClient.invalidateQueries({ queryKey: ["orchestrator", "reviews"] }),
        ]);
        if (result.agentId && openAgent) openAgent(result.agentId);
      }
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setStarting(null);
    }
  }

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const loading = reviews.isLoading || candidates.isLoading;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
      <Text style={muted}>
        Babysitting gives a PR its own worktree and agent. Its first message is a plan for you to confirm; after that it fixes
        failing CI and answers review comments.
      </Text>
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 8 }}>
        <TextInput
          value={url}
          onChangeText={setUrl}
          placeholder="https://github.com/owner/repo/pull/123"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            flex: 1,
            color: theme.colors.foreground,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
          }}
        />
        <Button theme={theme} primary label={starting === url && url ? "Starting…" : "Babysit URL"} onPress={() => url.trim() && void babysit(url.trim())} />
        <Button
          theme={theme}
          label={candidates.isFetching || reviews.isFetching ? "Refreshing…" : "Refresh"}
          onPress={() => {
            void candidates.refetch();
            void reviews.refetch();
          }}
        />
      </View>

      {(replies.data?.drafts.length ?? 0) > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>Replies waiting for you ({replies.data!.drafts.length})</Text>
          <Text style={muted}>The babysitter drafted these; they are posted as you only when you press Post. {'"Fixed in <sha>"'} replies and bot threads are posted automatically.</Text>
          {replies.data!.drafts.map((d) => (
            <View key={d.id} style={{ backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.statusWarning, borderLeftWidth: 4, borderRadius: 12, padding: layout.compact ? 12 : 16, gap: 8 }}>
              <Text style={muted}>
                {d.label} · {d.where}
                {d.replyingTo ? ` · replying to @${d.replyingTo}` : ""} · {timeAgo(d.createdAt)}
              </Text>
              {d.snippet ? <Text style={{ ...muted, fontStyle: "italic" }}>“{d.snippet.replace(/\s+/g, " ").slice(0, 300)}”</Text> : null}
              <TextInput
                value={edits[d.id] ?? d.body}
                onChangeText={(t) => setEdits((e) => ({ ...e, [d.id]: t }))}
                multiline
                style={{ minHeight: 90, color: theme.colors.foreground, backgroundColor: theme.colors.surface0, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, textAlignVertical: "top" }}
              />
              <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                <Button theme={theme} primary label={busy === d.id ? "Posting…" : "Post"} onPress={() => void replyAction(d.id, () => postCall({ id: d.id, body: edits[d.id] ?? d.body }))} />
                <Button theme={theme} label="Discard" onPress={() => void replyAction(d.id, () => discardCall({ id: d.id }))} />
                <Button theme={theme} label="Open PR" onPress={() => void openExternalUrl(d.pr)} />
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {(replies.data?.handled.length ?? 0) > 0 ? (
        <View style={{ gap: 6 }}>
          <Button theme={theme} label={showHandled ? "Hide your handled comments" : `Your comments handled (${replies.data!.handled.length})`} onPress={() => setShowHandled((v) => !v)} />
          {showHandled
            ? replies.data!.handled.map((h) => (
                <View key={`${h.pr}-${h.at}`} style={{ gap: 2, borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 8 }}>
                  <Text style={muted}>
                    {h.label} · {timeAgo(h.at)} · comment removed from the PR
                  </Text>
                  <Markdown>{`> ${h.comment.replace(/\n/g, "\n> ").slice(0, 600)}\n\n**Done:** ${h.done}`}</Markdown>
                </View>
              ))
            : null}
        </View>
      ) : null}

      {loading ? <Text style={muted}>Loading your PRs…</Text> : null}
      {candidates.error ? <Text style={{ color: theme.colors.statusDanger }}>{(candidates.error as Error).message}</Text> : null}
      {!loading && rows.length === 0 ? <Text style={muted}>You have no open PRs.</Text> : null}

      {rows.map((row) => {
        const agentId = row.babysat?.agentId ?? row.candidate?.babysitterId;
        return (
          <PrCard
            key={row.url}
            row={row}
            theme={theme}
            compact={layout.compact}
            starting={starting === row.url}
            onBabysit={() => void babysit(row.url)}
            onOpenAgent={openAgent && agentId ? () => openAgent(agentId) : undefined}
            paneOpen={!!agentId && (openAgentIds?.includes(agentId) ?? false)}
          />
        );
      })}
    </ScrollView>
  );
}

function PrCard(props: {
  row: Row;
  theme: PluginTheme;
  compact: boolean;
  starting: boolean;
  onBabysit: () => void;
  onOpenAgent?: () => void;
  /** The agent's chat pane is open beside the page, so the button closes it. */
  paneOpen?: boolean;
}) {
  const { row, theme } = props;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const b = row.babysat;
  const chip = b ? ciChip(b, theme) : { label: "Not babysat", color: theme.colors.foregroundMuted };
  const blocked = row.candidate?.blockedReason ?? null;
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor:
          b && needsYou(b)
            ? theme.colors.statusDanger
            : row.isDraft
              ? theme.colors.foregroundMuted
              : b
                ? theme.colors.accent
                : theme.colors.border,
        borderLeftWidth: (b && needsYou(b)) || row.isDraft ? 4 : 1,
        borderRadius: 12,
        padding: props.compact ? 12 : 16,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={muted}>
            {row.repo}#{row.number}
            {row.isDraft ? " · draft" : ""}
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{row.title}</Text>
          {b ? (
            <Text style={muted}>
              {b.unaddressed === null ? "comments: unknown" : `${b.unaddressed} unaddressed comment${b.unaddressed === 1 ? "" : "s"}`} ·
              updated {timeAgo(b.updatedAt)}
            </Text>
          ) : blocked ? (
            <Text style={muted}>{blocked}</Text>
          ) : null}
        </View>
        <Chip label={chip.label} color={chip.color} theme={theme} />
      </View>
      <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
        {props.onOpenAgent ? (
          <Button theme={theme} primary label={props.paneOpen ? "Close agent" : "Open agent"} onPress={props.onOpenAgent} />
        ) : !blocked ? (
          <Button theme={theme} primary label={props.starting ? "Starting…" : "Babysit"} onPress={props.onBabysit} />
        ) : null}
        <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(row.url)} />
      </View>
    </View>
  );
}

export function MyPrsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { data } = useReviews();
  const replies = useReplies();
  const attention = (data?.babysat ?? []).filter(needsYou).length + (replies.data?.drafts.length ?? 0);
  return (
    <SidebarRow
      icon="GitBranch"
      active={currentScreen?.screenId === "my-prs"}
      onPress={() => openScreen({ screenId: "my-prs" })}
      trailing={
        attention > 0 ? (
          <View style={{ backgroundColor: theme.colors.statusDanger, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{attention}</Text>
          </View>
        ) : undefined
      }
    />
  );
}
