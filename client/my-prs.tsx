import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { babysitCandidatesRpc, babysitStartRpc, type BabysatItem, type BabysitCandidate } from "../shared/contracts";
import { Button, Chip, ciChip, timeAgo, useReviews } from "./reviews";

const CANDIDATES_KEY = ["orchestrator", "babysit-candidates"];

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

export function MyPrsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const reviews = useReviews();
  const candidates = useCandidates();
  const startCall = useRpc(babysitStartRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [starting, setStarting] = useState<string | null>(null);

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
        if (result.agentId && navigation) navigation.openAgent({ agentId: result.agentId });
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

      {loading ? <Text style={muted}>Loading your PRs…</Text> : null}
      {candidates.error ? <Text style={{ color: theme.colors.statusDanger }}>{(candidates.error as Error).message}</Text> : null}
      {!loading && rows.length === 0 ? <Text style={muted}>You have no open PRs.</Text> : null}

      {rows.map((row) => (
        <PrCard
          key={row.url}
          row={row}
          theme={theme}
          compact={layout.compact}
          starting={starting === row.url}
          onBabysit={() => void babysit(row.url)}
          onOpenAgent={
            navigation && (row.babysat || row.candidate?.babysitterId)
              ? () => navigation.openAgent({ agentId: row.babysat?.agentId ?? row.candidate!.babysitterId! })
              : undefined
          }
        />
      ))}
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
          <Button theme={theme} primary label="Open agent" onPress={props.onOpenAgent} />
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
  const attention = (data?.babysat ?? []).filter(needsYou).length;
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
