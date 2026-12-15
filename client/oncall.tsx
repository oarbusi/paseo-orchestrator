import { AgentOpenButton, AgentOpenProvider, screenOpenAgent, useAgentPanes, type OrchestratorPageProps } from "./agent-pane";
import { useFeature } from "./settings";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Markdown, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  oncallCoverRpc,
  oncallDutyRpc,
  oncallMergeAllRpc,
  oncallMergeRpc,
  oncallPickRpc,
  oncallPostReplyRpc,
  oncallRunJobRpc,
  oncallStartFixRpc,
  oncallStartReproRpc,
  oncallAskInfoRpc,
  oncallLinkCloudpRpc,
  oncallSecurityFixRpc,
  oncallDismissAlertRpc,
  oncallSyncRpc,
  oncallUncoverRpc,
  oncallUnpickRpc,
  oncallViewRpc,
  oncallWeekRpc,
  oncallWeeklyRpc,
  type OncallJobView,
} from "../shared/contracts";
import { Button, Chip, timeAgo } from "./reviews";

const KEY = ["orchestrator", "oncall"];

function useOncall() {
  const view = useRpc(oncallViewRpc);
  return useQuery({
    queryKey: KEY,
    queryFn: () => view({}),
    refetchInterval: (q) => {
      const d = q.state.data;
      const running = d && [...d.help, ...d.issues, ...d.botPrs, ...d.tests, ...d.security].some((x) => x.job?.state === "running");
      return running ? 10_000 : 60_000;
    },
  });
}

type Theme = PluginTheme;

function Card({ theme, compact, accent, children }: { theme: Theme; compact: boolean; accent?: string; children: ReactNode }) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: accent ?? theme.colors.border,
        borderLeftWidth: accent ? 4 : 1,
        borderRadius: 12,
        padding: compact ? 12 : 16,
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}

function SectionTitle({ theme, title, right }: { theme: Theme; title: string; right?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700", flexShrink: 1 }}>{title}</Text>
      {right}
    </View>
  );
}

/** Chip for a security alert: what the analysis says to do, or what you already did. */
function securityChip(job: OncallJobView, theme: Theme): { label: string; color: string } {
  const v = job?.verdict;
  if (!job || job.state !== "done" || !v) return jobChip(job, theme);
  if (job.dismissed) return { label: "Dismissed", color: theme.colors.foregroundMuted };
  if (job.fix) return { label: "Fix in progress", color: theme.colors.accent };
  switch (v.action) {
    case "fix":
      return { label: v.kind === "bump" ? "Needs a bump" : "Needs a fix", color: v.urgency === "now" ? theme.colors.statusDanger : theme.colors.statusWarning };
    case "covered":
      return { label: "Covered by a PR", color: theme.colors.statusSuccess };
    case "dismiss":
      return { label: "Not exploitable", color: theme.colors.foregroundMuted };
    case "wait":
      return { label: "No patch yet", color: theme.colors.foregroundMuted };
    default:
      return { label: "No action", color: theme.colors.foregroundMuted };
  }
}

function jobChip(job: OncallJobView, theme: Theme, idle = "Not analyzed"): { label: string; color: string } {
  if (!job) return { label: idle, color: theme.colors.foregroundMuted };
  if (job.merged) return { label: "Merged", color: "#8957e5" };
  if (job.state === "running") {
    const label = job.stage === "reviewing" ? "Reviewing…" : job.stage === "fixing" ? "Fixing writing…" : "Analyzing…";
    return { label, color: theme.colors.foregroundMuted };
  }
  if (job.state === "failed") return { label: "Analysis failed", color: theme.colors.statusDanger };
  if (job.posted) return { label: "Replied", color: theme.colors.statusSuccess };
  if (job.fix) return { label: "Fix in progress", color: theme.colors.accent };
  if (job.triage?.reply) return { label: "Draft ready", color: theme.colors.statusWarning };
  return { label: "Analyzed", color: theme.colors.statusSuccess };
}

/** The on-call page as a full-page screen. "Open agent" arranges the workspace with the page beside the chat. */
export function OncallScreen({ theme, layout, navigation }: PluginScreenProps) {
  return (
    <AgentOpenProvider navigation={navigation} pagePanelId="oncall">
      <OncallPage theme={theme} layout={layout} openAgent={screenOpenAgent(navigation)} />
    </AgentOpenProvider>
  );
}

/** The on-call page as a workspace panel: "Open agent" toggles an agent chat pane beside it. */
export function OncallPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const panes = useAgentPanes(workspaceId, tab.id);
  return (
    <AgentOpenProvider panes={panes}>
      <OncallPage theme={theme} layout={layout} openAgent={panes.toggle} />
    </AgentOpenProvider>
  );
}

function OncallPage({ theme, layout, openAgent }: OrchestratorPageProps) {
  const { data, isLoading, error, refetch, isFetching } = useOncall();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [pickKey, setPickKey] = useState("");
  const [coverDay, setCoverDay] = useState("");

  const calls = {
    sync: useRpc(oncallSyncRpc),
    week: useRpc(oncallWeekRpc),
    cover: useRpc(oncallCoverRpc),
    uncover: useRpc(oncallUncoverRpc),
    pick: useRpc(oncallPickRpc),
    unpick: useRpc(oncallUnpickRpc),
    runJob: useRpc(oncallRunJobRpc),
    post: useRpc(oncallPostReplyRpc),
    fix: useRpc(oncallStartFixRpc),
    repro: useRpc(oncallStartReproRpc),
    askInfo: useRpc(oncallAskInfoRpc),
    linkCloudpD: useRpc(oncallLinkCloudpRpc),
    securityFix: useRpc(oncallSecurityFixRpc),
    dismissAlert: useRpc(oncallDismissAlertRpc),
    merge: useRpc(oncallMergeRpc),
    mergeAll: useRpc(oncallMergeAllRpc),
    duty: useRpc(oncallDutyRpc),
    weekly: useRpc(oncallWeeklyRpc),
  };

  async function act(id: string, fn: () => Promise<{ ok: boolean; message: string; agentId?: string }>, thenOpenAgent = false) {
    setBusy(id);
    try {
      const r = await fn();
      toast.show(r.message, { variant: r.ok ? "success" : "warning" });
      if (thenOpenAgent && r.ok && r.agentId && openAgent) openAgent(r.agentId);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
      await queryClient.invalidateQueries({ queryKey: KEY });
    }
  }

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const body = { color: theme.colors.foreground, fontSize: 14 };
  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  };

  if (isLoading || !data) {
    return (
      <View style={{ flex: 1, padding: pad, backgroundColor: theme.colors.surface0 }}>
        <Text style={muted}>{error ? (error as Error).message : "Loading on-call…"}</Text>
      </View>
    );
  }

  const statusChip =
    data.status === "on-call"
      ? { label: "On call now", color: theme.colors.statusSuccess }
      : data.status === "covering"
        ? { label: "Covering now", color: theme.colors.statusSuccess }
        : data.status === "week-off-hours"
          ? { label: `On call this week (outside ${data.hours})`, color: theme.colors.statusWarning }
          : { label: "Not on call", color: theme.colors.foregroundMuted };
  const safeCount = data.botPrs.filter((p) => p.safe && !p.job?.merged).length;

  function renderVerdict(id: string, job: OncallJobView) {
    const v = job?.verdict;
    if (!job || job.state !== "done" || !v) return null;
    const comment = drafts[id] ?? v.dismissComment;
    return (
      <View style={{ gap: 6 }}>
        {v.summary ? <Text style={body}>{v.summary}</Text> : null}
        <Text style={muted}>
          {[v.repo, v.alert ? `${v.alert.type} alert #${v.alert.number}` : null, v.risk ? `risk: ${v.risk}` : null, `urgency: ${v.urgency.replace("-", " ")}`].filter(Boolean).join(" · ")}
        </Text>
        {v.action === "fix" && v.fix ? <Text style={body}>Fix: {v.fix}</Text> : null}
        {v.action === "fix" && job.fix ? <Text style={muted}>Fix started {timeAgo(job.fix.at)} on branch {job.fix.branch}.</Text> : null}
        {v.action === "dismiss" && v.alert && !job.dismissed ? (
          <View style={{ gap: 6 }}>
            <Text style={{ ...muted, fontWeight: "600" }}>
              Dismiss on GitHub as "{v.dismissReason ?? "?"}" (visible to the team; edit the comment first)
            </Text>
            <TextInput
              value={comment}
              onChangeText={(t) => setDrafts((d) => ({ ...d, [id]: t }))}
              multiline
              style={{ ...inputStyle, minHeight: 64, textAlignVertical: "top" }}
            />
          </View>
        ) : null}
        {job.dismissed ? <Text style={muted}>Dismissed on GitHub {timeAgo(job.dismissed.at)}.</Text> : null}
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {v.action === "fix" && !job.fix ? (
            <>
              <Button theme={theme} primary={v.kind !== "code"} label={busy === `sfix:${id}` ? "Starting…" : "Start fix"} onPress={() => void act(`sfix:${id}`, () => calls.securityFix({ jobId: id, mode: "implement" }), true)} />
              <Button theme={theme} primary={v.kind === "code"} label="Plan first" onPress={() => void act(`sfix:${id}`, () => calls.securityFix({ jobId: id, mode: "plan" }), true)} />
            </>
          ) : null}
          {v.action === "covered" && v.coveredBy ? <Button theme={theme} primary label="Open the PR" onPress={() => void openExternalUrl(v.coveredBy!)} /> : null}
          {v.action === "dismiss" && v.alert && v.dismissReason && !job.dismissed ? (
            <Button theme={theme} primary label={busy === `dis:${id}` ? "Dismissing…" : "Dismiss on GitHub"} onPress={() => void act(`dis:${id}`, () => calls.dismissAlert({ jobId: id, comment }))} />
          ) : null}
          {job.dismissed ? <Button theme={theme} label="Alert on GitHub" onPress={() => void openExternalUrl(job.dismissed!.url)} /> : null}
        </View>
      </View>
    );
  }

  function renderAgentButton(job: OncallJobView) {
    const id = job?.fix?.agentId ?? job?.agentId;
    if (!id) return null;
    return <AgentOpenButton theme={theme} agentId={id} label={job?.fix ? "Open fix agent" : "Open agent"} />;
  }

  function renderReproButton(job: OncallJobView) {
    const id = job?.repro?.agentId;
    if (!id) return null;
    return <AgentOpenButton theme={theme} agentId={id} label="Open repro agent" />;
  }

  /** Triage recommendation, shown first on the card: the one action to take. */
  function renderRecommendation(t: NonNullable<NonNullable<OncallJobView>["triage"]>) {
    if (t.recommendation === "none" && !t.recommendationReason) return null;
    const colors: Record<string, string> = {
      reply: theme.colors.statusSuccess,
      "ask-info": theme.colors.statusWarning,
      repro: theme.colors.statusWarning,
      fix: theme.colors.statusWarning,
      none: theme.colors.foregroundMuted,
    };
    const labels: Record<string, string> = {
      reply: "Suggested first: post the reply",
      "ask-info": "Suggested first: ask the reporter for info",
      repro: "Suggested first: run a repro",
      fix: "Suggested first: fix in code",
      none: "No action suggested",
    };
    return (
      <Text style={{ color: colors[t.recommendation] ?? theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
        {labels[t.recommendation] ?? t.recommendation}
        {t.recommendationReason ? ` — ${t.recommendationReason}` : ""}
      </Text>
    );
  }

  /** One-click info request built from the triage's missing items (editable via the draft box is not needed here). */
  function infoRequestDraft(t: NonNullable<NonNullable<OncallJobView>["triage"]>): string {
    const missing = t.requiredInfo.filter((r) => r.status !== "provided");
    return `Hello, to reproduce and debug this further could you please share:\n${missing.map((m) => `- ${m.item}${m.status === "partial" ? " (more detail on what you have)" : ""}`).join("\n")}\n\nThank you!`;
  }

  function renderAnalysis(id: string, job: OncallJobView) {
    // The security verdict JSON is shown as actions on the card, not in the analysis text.
    const text = job?.triage?.analysis || job?.text?.replace(/```json[\s\S]*?```\s*$/, "").trim();
    if (!text || job?.state !== "done") return null;
    const open = expanded[id];
    return (
      <View style={{ gap: 6 }}>
        <Button theme={theme} label={open ? "Hide analysis" : "Show analysis"} onPress={() => setExpanded((e) => ({ ...e, [id]: !open }))} />
        {open ? <Markdown>{text}</Markdown> : null}
      </View>
    );
  }

  function renderReview(job: OncallJobView) {
    const r = job?.review;
    if (!r) return null;
    const count = `${r.forYou.length} for you`;
    return (
      <View style={{ gap: 4 }}>
        <Text style={{ ...muted, fontWeight: "600" }}>
          {r.clean
            ? "Writing review: clean"
            : r.summary.startsWith("Writing review skipped")
              ? "Writing review: not run"
              : `Writing review: ${r.autoFixed} auto-fixed · ${count} · ${r.valeAfter} Vale warning${r.valeAfter === 1 ? "" : "s"}`}
        </Text>
        {r.summary ? <Text style={muted}>{r.summary}</Text> : null}
        {r.forYou.map((f) => (
          <View key={f.id} style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.statusWarning, fontSize: 13 }}>
              {f.severity} · {f.rule} · {f.where}: {f.issue}
            </Text>
            <Text style={muted}>“{f.quote}”{f.suggestion ? ` → ${f.suggestion}` : ""}</Text>
          </View>
        ))}
        {r.remainingVale.length ? (
          <View style={{ gap: 2 }}>
            <Text style={{ ...muted, fontWeight: "600" }}>Vale still flags</Text>
            {r.remainingVale.slice(0, 6).map((f) => (
              <Text key={f.id} style={muted}>
                · {f.where} line {f.line}: {f.issue} (“{f.quote}”)
              </Text>
            ))}
            {r.remainingVale.length > 6 ? <Text style={muted}>· and {r.remainingVale.length - 6} more</Text> : null}
          </View>
        ) : null}
        {r.fixLog ? <Text style={muted}>What changed: {r.fixLog.slice(0, 600)}{r.fixLog.length > 600 ? "…" : ""}</Text> : null}
      </View>
    );
  }

  function renderTriage(id: string, job: OncallJobView, destination: "jira" | "github") {
    const t = job?.triage;
    if (!t || job?.state !== "done") return job?.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{job.error}</Text> : null;
    const missing = t.requiredInfo.filter((r) => r.status !== "provided");
    const draft = drafts[id] ?? t.reply?.body ?? "";
    return (
      <View style={{ gap: 8 }}>
        {renderRecommendation(t)}
        <Text style={body}>{t.summary}</Text>
        <Text style={muted}>
          {t.product} · waiting on {t.waitingOn} · {t.confidence} confidence{t.repo ? ` · ${t.repo}` : ""}
        </Text>
        {missing.length ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: 13 }}>
            Missing info: {missing.map((m) => `${m.item}${m.status === "partial" ? " (partial)" : ""}`).join(", ")}
          </Text>
        ) : null}
        {t.nextActions.length ? <Text style={body}>Next: {t.nextActions.join(" · ")}</Text> : null}
        {t.reply && !job.posted ? (
          <View style={{ gap: 6 }}>
            <Text style={{ ...muted, fontWeight: "600" }}>
              Draft {destination === "jira" ? "Jira" : "public GitHub"} reply (edit before posting)
            </Text>
            <TextInput
              value={draft}
              onChangeText={(v) => setDrafts((d) => ({ ...d, [id]: v }))}
              multiline
              style={{ ...inputStyle, minHeight: 110, textAlignVertical: "top" }}
            />
          </View>
        ) : null}
        {job.repro ? (
          <Text style={muted}>
            {job.repro.state === "running"
              ? "Repro agent running…"
              : job.repro.state === "failed"
                ? `Repro failed: ${job.repro.error ?? "the agent did not finish"}.`
                : `Repro: ${job.repro.result?.slice(0, 300) || "finished (open the agent for details)"}`}
          </Text>
        ) : null}
        {job.infoAsked ? <Text style={muted}>Info requested from the reporter {timeAgo(job.infoAsked.at)}.</Text> : null}
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {t.repro && !job.repro ? (
            <Button theme={theme} label={busy === `repro:${id}` ? "Starting…" : "Start repro"} onPress={() => void act(`repro:${id}`, () => calls.repro({ jobId: id }), true)} />
          ) : null}
          {missing.length && !job.infoAsked && !job.posted ? (
            <Button theme={theme} label={busy === `ask:${id}` ? "Posting…" : "Ask for missing info"} onPress={() => void act(`ask:${id}`, () => calls.askInfo({ jobId: id, body: infoRequestDraft(t) }))} />
          ) : null}
          {destination === "jira" ? (
            job.cloudpD ? (
              <Button theme={theme} label={job.cloudpD.key} onPress={() => void openExternalUrl(job.cloudpD!.url)} />
            ) : (
              <Button theme={theme} label={busy === `cloudpd:${id}` ? "Creating…" : "Create CLOUDP tracker"} onPress={() => void act(`cloudpd:${id}`, () => calls.linkCloudpD({ jobId: id }))} />
            )
          ) : null}
        </View>
        {renderReview(job)}
        {job.posted ? <Text style={muted}>Replied {timeAgo(job.posted.at)}</Text> : null}
        {renderAnalysis(id, job)}
      </View>
    );
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
      {/* Status and schedule */}
      <Card theme={theme} compact={layout.compact}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600", flex: 1 }}>On-call · week of {data.week}</Text>
          <Chip label={statusChip.label} color={statusChip.color} theme={theme} />
        </View>
        <Text style={muted}>
          Mon–Fri {data.hours}. Automatic triage runs only while you are on call or covering.
          {data.helpLastPoll ? ` HELP queue checked ${timeAgo(data.helpLastPoll)}.` : ""}
          {data.dashboard?.updated ? ` Dashboard published ${data.dashboard.updated}.` : ""}
        </Text>
        {data.helpError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>HELP queue: {data.helpError}</Text> : null}
        {data.dashboard?.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>Dashboard: {data.dashboard.error}</Text> : null}
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <Button
            theme={theme}
            primary={!data.thisWeek}
            label={data.thisWeek ? "Not on call this week" : "I'm on call this week"}
            onPress={() => void act("week", () => calls.week({ on: !data.thisWeek }))}
          />
          <Button theme={theme} label="Cover rest of today" onPress={() => void act("cover", () => calls.cover({}))} />
          <TextInput
            value={coverDay}
            onChangeText={setCoverDay}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            style={{ ...inputStyle, width: 130 }}
          />
          <Button theme={theme} label="Cover that day" onPress={() => coverDay && void act("coverday", () => calls.cover({ day: coverDay }))} />
          <Button theme={theme} label={busy === "sync" || isFetching ? "Refreshing…" : "Refresh now"} onPress={() => void act("sync", () => calls.sync({}))} />
        </View>
        {data.covers.map((c) => (
          <View key={c.from} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <Text style={muted}>
              Covering {new Date(c.from).toLocaleString()} → {new Date(c.until).toLocaleTimeString()}
            </Text>
            <Button theme={theme} label="Remove" onPress={() => void act("uncover", () => calls.uncover({ from: c.from }))} />
          </View>
        ))}
        {data.startHere ? <Markdown>{`**Start here:** ${data.startHere}`}</Markdown> : null}
        {data.resolvedSincePublished.prs + data.resolvedSincePublished.issues + data.resolvedSincePublished.alerts > 0 ? (
          <Text style={muted}>
            Hidden since the dashboard was published (resolved on GitHub):{" "}
            {[
              data.resolvedSincePublished.prs ? `${data.resolvedSincePublished.prs} merged/closed bot PR(s)` : "",
              data.resolvedSincePublished.issues ? `${data.resolvedSincePublished.issues} closed issue(s)` : "",
              data.resolvedSincePublished.alerts ? `${data.resolvedSincePublished.alerts} fixed alert(s)` : "",
            ]
              .filter(Boolean)
              .join(", ")}
            .
          </Text>
        ) : null}
      </Card>

      {/* HELP */}
      <SectionTitle theme={theme} title={`HELP & priority tickets (${data.help.length})`} />
      <Text style={muted}>Needs Triage / Ready for Work, unassigned, yours or the team's, plus tickets you pick up.</Text>
      <View style={{ flexDirection: "row", gap: 6 }}>
        <TextInput
          value={pickKey}
          onChangeText={setPickKey}
          placeholder="Pick up a ticket, e.g. HELP-123456"
          placeholderTextColor={theme.colors.foregroundMuted}
          autoCapitalize="characters"
          style={{ ...inputStyle, flex: 1 }}
        />
        <Button
          theme={theme}
          primary
          label={busy === "pick" ? "Picking up…" : "Pick up"}
          onPress={() => pickKey.trim() && void act("pick", async () => {
            const r = await calls.pick({ key: pickKey });
            if (r.ok) setPickKey("");
            return r;
          })}
        />
      </View>
      {data.help.length === 0 ? <Text style={muted}>No HELP tickets need you.</Text> : null}
      {data.help.map((t) => {
        const id = `help:${t.key}`;
        const chip = jobChip(t.job, theme, "Not triaged");
        return (
          <Card key={t.key} theme={theme} compact={layout.compact} accent={t.job?.triage?.reply && !t.job.posted ? theme.colors.statusWarning : undefined}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {t.key} · {t.priority} · {t.status} · {t.assignee ?? "unassigned"}
                  {t.picked ? " · picked up" : ""}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{t.summary}</Text>
              </View>
              <Chip label={chip.label} color={chip.color} theme={theme} />
            </View>
            {renderTriage(id, t.job, "jira")}
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {t.job?.triage?.reply && !t.job.posted ? (
                <Button
                  theme={theme}
                  primary
                  label={busy === `post:${id}` ? "Posting…" : "Post reply to Jira"}
                  onPress={() => void act(`post:${id}`, () => calls.post({ jobId: id, body: drafts[id] ?? t.job!.triage!.reply!.body }))}
                />
              ) : null}
              {t.job?.triage?.fixable && !t.job.fix ? (
                <Button theme={theme} label="Start fix" onPress={() => void act(`fix:${id}`, () => calls.fix({ jobId: id }), true)} />
              ) : null}
              {renderReproButton(t.job)}
              {renderAgentButton(t.job)}
              <Button theme={theme} label="Jira" onPress={() => void openExternalUrl(t.url)} />
              {t.job?.state !== "running" ? (
                <Button theme={theme} label={t.job ? "Re-triage" : "Triage"} onPress={() => void act(`re:${id}`, () => calls.runJob({ kind: "help-triage", target: t.key }))} />
              ) : null}
              {t.picked ? <Button theme={theme} label="Stop tracking" onPress={() => void act(`unpick:${t.key}`, () => calls.unpick({ key: t.key }))} /> : null}
            </View>
          </Card>
        );
      })}

      {/* Linked GitHub issues */}
      <SectionTitle theme={theme} title={`Linked GitHub issues (${data.issues.length})`} />
      {data.issues.map((i) => {
        const id = `issue:${i.url}`;
        const handled = Boolean(i.handledReason);
        const chip = handled ? { label: "Handled by team", color: theme.colors.foregroundMuted } : jobChip(i.job, theme, "Not triaged");
        const showDraft = !handled && i.job?.triage?.reply && !i.job.posted;
        return (
          <Card key={i.url} theme={theme} compact={layout.compact} accent={showDraft ? theme.colors.statusWarning : undefined}>
            <View style={{ gap: 8, opacity: handled ? 0.7 : 1 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {i.label} · {i.tickets.map((t) => t.key).join(", ")} · {i.status}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{i.description}</Text>
              </View>
              <Chip label={chip.label} color={chip.color} theme={theme} />
            </View>
            {handled ? (
              <Text style={body}>Already handled: {i.handledReason}. No reply needed from you unless you want to step in.</Text>
            ) : (
              renderTriage(id, i.job, "github")
            )}
            </View>
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {showDraft ? (
                <Button
                  theme={theme}
                  primary
                  label={busy === `post:${id}` ? "Posting…" : "Post reply on GitHub"}
                  onPress={() => void act(`post:${id}`, () => calls.post({ jobId: id, body: drafts[id] ?? i.job!.triage!.reply!.body }))}
                />
              ) : null}
              {!handled && i.job?.triage?.fixable && !i.job.fix ? (
                <Button theme={theme} label="Start fix" onPress={() => void act(`fix:${id}`, () => calls.fix({ jobId: id }), true)} />
              ) : null}
              {renderReproButton(i.job)}
              {renderAgentButton(i.job)}
              <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(i.url)} />
              {i.job?.state !== "running" ? (
                <Button
                  theme={theme}
                  label={handled ? "Triage anyway" : i.job ? "Re-triage" : "Triage"}
                  onPress={() => void act(`re:${id}`, () => calls.runJob({ kind: "issue-triage", target: i.url }))}
                />
              ) : null}
            </View>
          </Card>
        );
      })}

      {/* Bot PRs */}
      <SectionTitle
        theme={theme}
        title={`Bot PRs (${data.botPrs.length})`}
        right={
          safeCount > 0 ? (
            <Button
              theme={theme}
              primary
              label={busy === "mergeall" ? "Merging…" : `Approve & merge all safe (${safeCount})`}
              onPress={() => void act("mergeall", () => calls.mergeAll({}))}
            />
          ) : undefined
        }
      />
      <Text style={muted}>Safe = bucket safe/easy with passing CI and no other required reviewer; re-checked live before approving. cluster-first PRs wait for the cluster update.</Text>
      {data.botPrs.map((p) => {
        const id = `pr:${p.url}`;
        const chip = p.job?.merged
          ? jobChip(p.job, theme)
          : p.needsOthers
            ? { label: "Needs another review", color: theme.colors.statusWarning }
            : p.safe
              ? { label: "Safe", color: theme.colors.statusSuccess }
              : jobChip(p.job, theme, p.bucket || "unknown");
        // Structured verdict; older analyses fall back to the trailing RECOMMENDATION line.
        const recLine = /RECOMMENDATION:\s*(MERGE|FIX|WAIT)/i.exec(p.job?.text ?? "")?.[1]?.toLowerCase();
        const rec = p.job?.prVerdict?.recommendation ?? (["merge", "fix", "wait"].includes(recLine ?? "") ? (recLine as "merge" | "fix" | "wait") : undefined);
        const rationale = p.job?.prVerdict?.rationale;
        // Merge button follows the agent's recommendation; without an analysis, fall back to the dashboard's "safe" bucket.
        const canMerge = !p.job?.merged && (rec ? rec === "merge" : p.safe);
        const recColor = rec === "merge" ? theme.colors.statusSuccess : rec === "fix" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
        return (
          <Card key={p.url} theme={theme} compact={layout.compact} accent={p.job?.merged ? "#8957e5" : p.safe ? theme.colors.statusSuccess : undefined}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {p.label} · {p.bucket} · CI {p.ci} · {p.size} · opened {p.opened}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{p.title}</Text>
                {p.notes ? <Text style={muted}>{p.notes}</Text> : null}
                {p.reviewLabel ? <Text style={{ ...body, color: p.needsOthers ? theme.colors.statusWarning : theme.colors.foreground }}>{p.reviewLabel}</Text> : null}
              </View>
              <Chip label={chip.label} color={chip.color} theme={theme} />
            </View>
            {rec ? (
              <Text style={{ color: recColor, fontSize: 13, fontWeight: "600" }}>
                Agent recommends: {rec}
                {rationale ? ` — ${rationale}` : ""}
              </Text>
            ) : null}
            {renderAnalysis(id, p.job)}
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {canMerge ? (
                <Button theme={theme} primary={p.safe} label={busy === `merge:${id}` ? "Merging…" : "Approve & merge"} onPress={() => void act(`merge:${id}`, () => calls.merge({ url: p.url }))} />
              ) : null}
              {!p.job?.merged && p.job?.state !== "running" && p.bucket !== "cluster-first" ? (
                <Button theme={theme} label={p.job ? "Re-analyze" : "Analyze"} onPress={() => void act(`an:${id}`, () => calls.runJob({ kind: "botpr-analysis", target: p.url }))} />
              ) : null}
              {renderAgentButton(p.job)}
              <Button theme={theme} label="GitHub" onPress={() => void openExternalUrl(p.url)} />
            </View>
          </Card>
        );
      })}

      {/* Security */}
      <SectionTitle theme={theme} title={`Security alerts (${data.security.length})`} />
      {data.security.map((s) => {
        const chip = securityChip(s.job, theme);
        return (
          <Card key={s.key} theme={theme} compact={layout.compact}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>
                  {s.repo} · {s.scope} · {s.severity} · since {s.firstOpened}
                </Text>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>{s.description}</Text>
              </View>
              <Chip label={chip.label} color={chip.color} theme={theme} />
            </View>
            {renderVerdict(`sec:${s.key}`, s.job)}
            {renderAnalysis(`sec:${s.key}`, s.job)}
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              {s.job?.state !== "running" ? (
                <Button theme={theme} label={s.job ? "Re-analyze" : "Analyze"} onPress={() => void act(`sec:${s.key}`, () => calls.runJob({ kind: "security-analysis", target: s.key }))} />
              ) : null}
              {renderAgentButton(s.job)}
              {s.scopeUrl ? <Button theme={theme} label="Alerts" onPress={() => void openExternalUrl(s.scopeUrl!)} /> : null}
              {s.ruleUrl ? <Button theme={theme} label="Advisory" onPress={() => void openExternalUrl(s.ruleUrl!)} /> : null}
            </View>
          </Card>
        );
      })}

      {/* Test suite */}
      <SectionTitle theme={theme} title="Nightly test suite" />
      {data.tests.map((t) => {
        const noise = t.status.includes("🟡") || t.status.includes("🟢");
        return (
          <Card key={t.runUrl || t.date} theme={theme} compact={layout.compact} accent={noise ? undefined : theme.colors.statusDanger}>
            <View style={{ gap: 8 }}>
              <Text style={body}>
                {t.status} {t.date} · {t.summary}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                {!noise && t.job?.state !== "running" ? (
                  <Button theme={theme} label={t.job ? "Re-investigate" : "Investigate"} onPress={() => void act(`test:${t.runUrl}`, () => calls.runJob({ kind: "test-investigation", target: t.runUrl }))} />
                ) : null}
                {t.job?.state === "running" ? <Text style={muted}>Investigating…</Text> : null}
                {renderAgentButton(t.job)}
                {t.runUrl ? <Button theme={theme} label="Run" onPress={() => void openExternalUrl(t.runUrl)} /> : null}
              </View>
            </View>
            {renderAnalysis(`test:${t.runUrl}`, t.job)}
          </Card>
        );
      })}

      {/* Human PRs */}
      {data.humanPrsSummary ? (
        <>
          <SectionTitle theme={theme} title="Human PRs" />
          <Text style={muted}>{data.humanPrsSummary} Reviews requested from you are handled on the PR reviews page.</Text>
        </>
      ) : null}

      {/* Manual duties */}
      <SectionTitle
        theme={theme}
        title="Manual duties"
        right={
          <Button
            theme={theme}
            label={data.weekly?.state === "running" ? "Drafting…" : data.weekly ? "Redraft weekly summary" : "Draft weekly summary"}
            onPress={() => data.weekly?.state !== "running" && void act("weekly", () => calls.weekly({}))}
          />
        }
      />
      {data.duties.map((d) => (
        <View key={d.index} style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
          <Button theme={theme} primary={d.done} label={d.done ? "✓" : "○"} onPress={() => void act(`duty:${d.index}`, () => calls.duty({ index: d.index, done: !d.done }))} />
          <View style={{ flex: 1, opacity: d.done ? 0.6 : 1 }}>
            <Markdown>{d.text}</Markdown>
          </View>
        </View>
      ))}
      {data.weekly?.state === "done" && data.weekly.text ? (
        <Card theme={theme} compact={layout.compact}>
          <Text style={{ ...muted, fontWeight: "600" }}>Weekly summary draft (copy into the on-call document)</Text>
          <Markdown>{data.weekly.text}</Markdown>
        </Card>
      ) : null}
    </ScrollView>
  );
}

export function OncallSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const enabled = useFeature("oncall");
  const { data } = useOncall();
  const active = data?.status === "on-call" || data?.status === "covering";
  const pending = data
    ? data.help.filter((t) => t.job?.triage?.reply && !t.job.posted).length +
      data.issues.filter((i) => !i.handledReason && i.job?.triage?.reply && !i.job.posted).length +
      data.botPrs.filter((p) => p.safe && !p.job?.merged).length
    : 0;
  if (!enabled) return null;
  return (
    <SidebarRow
      icon="Siren"
      active={currentScreen?.screenId === "oncall"}
      onPress={() => openScreen({ screenId: "oncall" })}
      trailing={
        active ? (
          <View style={{ backgroundColor: pending ? theme.colors.statusWarning : theme.colors.statusSuccess, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{pending ? pending : "on"}</Text>
          </View>
        ) : undefined
      }
    />
  );
}
