import { screenOpenAgent, useAgentPanes, type OrchestratorPageProps } from "./agent-pane";
import { useFeature } from "./settings";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  nonEpicHideRpc,
  nonEpicRetriageRpc,
  nonEpicStartRpc,
  nonEpicTriageRpc,
  nonEpicViewRpc,
  type Ticket,
} from "../shared/contracts";
import { Button, Chip, timeAgo } from "./reviews";

const KEY = ["orchestrator", "nonepic"];

export function useNonEpic() {
  const view = useRpc(nonEpicViewRpc);
  return useQuery({
    queryKey: KEY,
    queryFn: () => view({}),
    // Poll quickly while triage agents are working.
    refetchInterval: (query) => (query.state.data && query.state.data.status !== "idle" ? 5_000 : 60_000),
  });
}

const MERGED_PURPLE = "#8957e5";

function prChip(t: Ticket, theme: PluginTheme): { label: string; color: string } | null {
  const pr = t.pr;
  if (!pr) return null;
  if (pr.state === "MERGED") return { label: "Merged", color: MERGED_PURPLE };
  if (pr.state === "CLOSED") return { label: "PR closed", color: theme.colors.foregroundMuted };
  if (pr.readyToMerge) return { label: pr.label, color: theme.colors.statusSuccess };
  if (pr.isDraft) return { label: pr.label, color: theme.colors.foregroundMuted };
  if (/failing|conflicts|changes requested/i.test(pr.label)) return { label: pr.label, color: theme.colors.statusDanger };
  return { label: pr.label, color: theme.colors.statusWarning };
}

function effortChip(t: Ticket, theme: PluginTheme): { label: string; color: string } {
  if (t.jira?.done) return { label: "Ticket closed", color: theme.colors.foregroundMuted };
  const fromPr = prChip(t, theme);
  if (fromPr) return fromPr;
  if (t.started) return { label: t.started.mode === "plan" ? "Planning" : t.started.mode === "run" ? "Running" : "Started", color: theme.colors.accent };
  switch (t.triage.state) {
    case "pending":
    case "running":
      return { label: "Triaging…", color: theme.colors.foregroundMuted };
    case "failed":
      return { label: "Triage failed", color: theme.colors.statusDanger };
  }
  switch (t.triage.effort) {
    case "quick":
      return { label: "Quick win", color: theme.colors.statusSuccess };
    case "medium":
      return { label: "Medium", color: theme.colors.statusWarning };
    case "needs-detail":
      return { label: "Needs detail", color: theme.colors.statusDanger };
    default:
      return { label: "Non-coding", color: theme.colors.foregroundMuted };
  }
}

function startable(t: Ticket): boolean {
  if (t.started || t.triage.state !== "done") return false;
  if (t.triage.effort === "non-coding") return t.triage.agentRunnable === true;
  return !!t.repo;
}

/** The non-epic page as a full-page screen. "Open agent" navigates to the ticket's agent. */
export function NonEpicScreen({ theme, layout, navigation }: PluginScreenProps) {
  return <NonEpicPage theme={theme} layout={layout} openAgent={screenOpenAgent(navigation)} />;
}

/** The non-epic page as a workspace panel: "Open agent" splits an agent chat pane beside it. */
export function NonEpicPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const panes = useAgentPanes(workspaceId, tab.id);
  return <NonEpicPage theme={theme} layout={layout} openAgent={panes.toggle} openAgentIds={panes.openIds} />;
}

function NonEpicPage({ theme, layout, openAgent, openAgentIds }: OrchestratorPageProps) {
  const { data, isLoading, error, refetch, isFetching } = useNonEpic();
  const queryClient = useQueryClient();
  const toast = useToast();
  const triageCall = useRpc(nonEpicTriageRpc);
  const retriageCall = useRpc(nonEpicRetriageRpc);
  const startCall = useRpc(nonEpicStartRpc);
  const hideCall = useRpc(nonEpicHideRpc);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);

  const tickets = useMemo(() => (data?.tickets ?? []).filter((t) => showHidden || !t.hidden), [data, showHidden]);
  const hiddenCount = (data?.tickets ?? []).filter((t) => t.hidden).length;
  const running = data?.status !== undefined && data.status !== "idle";

  async function act<T extends { started?: boolean; message: string }>(id: string, fn: () => Promise<T>, success = "success" as const) {
    setBusy(id);
    try {
      const result = await fn();
      toast.show(result.message, { variant: result.started === false ? "warning" : success });
      return result;
    } catch (e) {
      toast.error((e as Error).message);
      return null;
    } finally {
      setBusy(null);
      await queryClient.invalidateQueries({ queryKey: KEY });
    }
  }

  async function startMany(keys: string[], mode?: "implement" | "plan" | "run") {
    for (const key of keys) {
      await act(`start:${key}`, () => startCall({ key, mode }));
    }
    setSelected([]);
  }

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const body = { color: theme.colors.foreground, fontSize: 14 };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
      <View style={{ flexDirection: layout.compact ? "column" : "row", gap: 8, alignItems: layout.compact ? "stretch" : "center" }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>Ready for Work (non-epic)</Text>
          <Text style={muted}>
            {data?.status === "fetching"
              ? "Pulling tickets from Jira…"
              : data?.status === "triaging"
                ? "Triage agents are working…"
                : data?.runAt
                  ? `Last triage ${timeAgo(data.runAt)} · ${tickets.filter((t) => t.inQueue).length} of ${data.total ?? "?"} in the column`
                  : "Not triaged yet."}
          </Text>
        </View>
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {selected.length > 0 ? (
            <Button theme={theme} primary label={`Start selected (${selected.length}, suggested mode)`} onPress={() => void startMany(selected)} />
          ) : null}
          <Button
            theme={theme}
            primary={selected.length === 0}
            label={running ? "Triaging…" : busy === "triage" ? "Starting…" : "Triage non-epic"}
            onPress={() => !running && void act("triage", () => triageCall({}), "success")}
          />
          <Button theme={theme} label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
        </View>
      </View>

      {data?.error ? <Text style={{ color: theme.colors.statusDanger }}>{data.error}</Text> : null}
      {error ? <Text style={{ color: theme.colors.statusDanger }}>{(error as Error).message}</Text> : null}
      {isLoading ? <Text style={muted}>Loading…</Text> : null}
      {!isLoading && tickets.length === 0 && !running ? (
        <Text style={muted}>Press "Triage non-epic" to pull the Ready for Work tickets from the board and triage them.</Text>
      ) : null}

      {tickets.map((t) => {
        const chip = effortChip(t, theme);
        const isSelected = selected.includes(t.key);
        return (
          <View
            key={t.key}
            style={{
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: isSelected
                ? theme.colors.accent
                : t.pr?.state === "MERGED"
                  ? MERGED_PURPLE
                  : t.pr?.readyToMerge
                    ? theme.colors.statusSuccess
                    : t.started
                      ? theme.colors.accent
                      : theme.colors.border,
              borderLeftWidth: (t.triage.effort === "quick" && !t.started) || t.pr?.readyToMerge || t.pr?.state === "MERGED" ? 4 : 1,
              borderLeftColor:
                t.pr?.state === "MERGED"
                  ? MERGED_PURPLE
                  : t.pr?.readyToMerge || (t.triage.effort === "quick" && !t.started)
                    ? theme.colors.statusSuccess
                    : undefined,
              borderRadius: 12,
              padding: layout.compact ? 12 : 16,
              gap: 8,
              opacity: t.hidden ? 0.6 : t.jira?.done ? 0.75 : 1,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {t.inQueue ? `#${t.rank} · ` : ""}
                  {t.key} · {t.type} · {t.priority}
                  {t.repo ? ` · ${t.repo.split("/")[1]}${t.repoSource === "agent" ? " (agent's pick)" : ""}` : ""}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{t.summary}</Text>
              </View>
              <View style={{ gap: 4, alignItems: "flex-end" }}>
                <Chip label={chip.label} color={chip.color} theme={theme} />
                {t.triage.updatedSinceTriage && !t.started ? <Chip label="Updated since triage" color={theme.colors.statusWarning} theme={theme} /> : null}
                {t.triage.confidence && t.triage.state === "done" && !t.started ? (
                  <Text style={muted}>{t.triage.confidence} confidence</Text>
                ) : null}
              </View>
            </View>

            {t.triage.updatedSinceTriage && !t.started ? (
              <Text style={{ ...body, color: theme.colors.statusWarning }}>Updated in Jira since this was triaged. Consider a re-triage.</Text>
            ) : null}
            {t.triage.summary ? <Text style={body}>{t.triage.summary}</Text> : null}
            {t.triage.planFirst && !t.started ? (
              <Text style={{ ...body, color: theme.colors.statusWarning }}>
                Triage suggests Plan first{t.triage.planFirstReason ? `: ${t.triage.planFirstReason}` : ""}.
              </Text>
            ) : null}
            {t.triage.effort === "non-coding" && !t.started ? (
              <Text style={body}>
                {t.triage.agentRunnable === true
                  ? "Non-coding: an agent can run this and post the results to the ticket."
                  : t.triage.agentRunnable === false
                    ? `Non-coding, needs a human${t.triage.agentRunnableReason ? `: ${t.triage.agentRunnableReason}` : ""}.`
                    : "Non-coding (triaged before agent-runnability checks; re-triage to see if an agent can run it)."}
              </Text>
            ) : null}
            {t.triage.approach.length > 0 && !t.started ? (
              <View style={{ gap: 2 }}>
                {t.triage.approach.map((step, i) => (
                  <Text key={i} style={body}>
                    {i + 1}. {step}
                  </Text>
                ))}
              </View>
            ) : null}
            {t.triage.questions.length > 0 && !t.started ? (
              <View style={{ gap: 2 }}>
                <Text style={{ ...muted, fontWeight: "600" }}>Open questions</Text>
                {t.triage.questions.map((q, i) => (
                  <Text key={i} style={body}>
                    • {q}
                  </Text>
                ))}
              </View>
            ) : null}
            {t.triage.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{t.triage.error}</Text> : null}
            {t.started ? <Text style={muted}>Jira: {t.started.jira} · started {timeAgo(t.started.at)}</Text> : null}
            {t.started?.mode === "run" && t.started.reportPostedAt ? (
              <Text style={{ ...body, fontWeight: "600" }}>Report posted on the ticket {timeAgo(t.started.reportPostedAt)}. Share it in the Slack channel when you're ready · close the ticket in Jira.</Text>
            ) : null}
            {t.pr ? (
              <Text style={t.pr.state === "MERGED" ? { ...body, color: MERGED_PURPLE, fontWeight: "600" } : body}>
                PR #{t.pr.number}: {t.pr.label}
                {t.pr.state === "MERGED" && !t.jira?.done ? " · close the ticket in Jira when you're ready" : ""}
                {t.pr.state === "OPEN" && !t.pr.isDraft && t.pr.reviewDecision === "APPROVED" && !t.pr.readyToMerge ? " (approved)" : ""}
              </Text>
            ) : t.started && t.started.mode !== "run" ? (
              <Text style={muted}>No PR yet (looks for branch {t.key}).</Text>
            ) : null}
            {t.jira?.done ? (
              <Text style={{ ...body, fontWeight: "600" }}>
                Ticket is {t.jira.status} in Jira. Hide this card when you're done with it.
              </Text>
            ) : null}

            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {t.started && openAgent ? (
                <Button
                  theme={theme}
                  primary
                  label={openAgentIds?.includes(t.started.agentId) ? "Close agent" : "Open agent"}
                  onPress={() => openAgent(t.started!.agentId)}
                />
              ) : null}
              {startable(t) && t.triage.effort === "non-coding" ? (
                <>
                  <Button
                    theme={theme}
                    primary
                    label={busy === `start:${t.key}` ? "Starting…" : "Run"}
                    onPress={() => void startMany([t.key], "run")}
                  />
                  <Button
                    theme={theme}
                    label={isSelected ? "Unselect" : "Select"}
                    onPress={() => setSelected((s) => (isSelected ? s.filter((k) => k !== t.key) : [...s, t.key]))}
                  />
                </>
              ) : startable(t) ? (
                <>
                  <Button
                    theme={theme}
                    primary={!t.triage.planFirst}
                    label={busy === `start:${t.key}` ? "Starting…" : "Start"}
                    onPress={() => void startMany([t.key], "implement")}
                  />
                  <Button
                    theme={theme}
                    primary={t.triage.planFirst}
                    label="Plan first"
                    onPress={() => void startMany([t.key], "plan")}
                  />
                  <Button
                    theme={theme}
                    label={isSelected ? "Unselect" : "Select"}
                    onPress={() => setSelected((s) => (isSelected ? s.filter((k) => k !== t.key) : [...s, t.key]))}
                  />
                </>
              ) : null}
              {t.pr ? (
                <Button theme={theme} primary={t.pr.readyToMerge} label={`PR #${t.pr.number}`} onPress={() => void openExternalUrl(t.pr!.url)} />
              ) : null}
              <Button theme={theme} primary={t.pr?.state === "MERGED" && !t.jira?.done} label="Jira" onPress={() => void openExternalUrl(t.url)} />
              {!t.started && t.triage.state !== "running" && t.triage.state !== "pending" ? (
                <Button theme={theme} primary={t.triage.updatedSinceTriage} label="Re-triage" onPress={() => void act(`re:${t.key}`, () => retriageCall({ key: t.key }))} />
              ) : null}
              <Button
                theme={theme}
                primary={Boolean(t.jira?.done) && !t.hidden}
                label={t.hidden ? "Unhide" : "Hide"}
                onPress={() => void act(`hide:${t.key}`, async () => ({ ...(await hideCall({ keys: [t.key], hidden: !t.hidden })), message: t.hidden ? "Unhidden" : "Hidden" }))}
              />
            </View>
          </View>
        );
      })}

      {hiddenCount > 0 ? (
        <View style={{ alignItems: "center" }}>
          <Button theme={theme} label={showHidden ? "Hide hidden" : `Show hidden (${hiddenCount})`} onPress={() => setShowHidden((v) => !v)} />
        </View>
      ) : null}
    </ScrollView>
  );
}

export function NonEpicSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const enabled = useFeature("nonEpic");
  const { data } = useNonEpic();
  const quick = (data?.tickets ?? []).filter((t) => !t.hidden && !t.started && t.triage.effort === "quick").length;
  if (!enabled) return null;
  return (
    <SidebarRow
      icon="ListTodo"
      active={currentScreen?.screenId === "non-epic"}
      onPress={() => openScreen({ screenId: "non-epic" })}
      trailing={
        quick > 0 ? (
          <View style={{ backgroundColor: theme.colors.statusSuccess, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{quick}</Text>
          </View>
        ) : undefined
      }
    />
  );
}
