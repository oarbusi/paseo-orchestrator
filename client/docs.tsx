import { AgentOpenButton, AgentOpenProvider, screenOpenAgent, useAgentPanes, type OrchestratorPageProps } from "./agent-pane";
import { useFeature } from "./settings";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Markdown, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  docsCommentsRpc,
  docsCreateRpc,
  docsPublishRpc,
  docsPullRpc,
  docsDiffRpc,
  docsDismissRpc,
  docsDraftRpc,
  docsReviseRpc,
  docsHideRpc,
  docsListRpc,
  docsResumeRpc,
  docsStopRpc,
  type DocFindingView,
  type DocItem,
} from "../shared/contracts";
import { Button, Chip, timeAgo } from "./reviews";

const KEY = ["orchestrator", "docs"];
const RUNNING = ["gathering", "drafting", "reviewing", "fixing", "perspectives", "revising", "publishing", "pulling", "commenting"];
const WORDS_PER_MINUTE = 230;

export function useDocs() {
  const list = useRpc(docsListRpc);
  return useQuery({
    queryKey: KEY,
    queryFn: () => list({}),
    refetchInterval: (q) => (q.state.data?.items.some((d) => RUNNING.includes(d.stage)) ? 5_000 : 60_000),
  });
}

const TYPE_LABEL: Record<DocItem["type"], string> = { "tech-design": "Tech design", scope: "Scope", "free-form": "Free-form" };
const LENGTH_LABEL: Record<DocItem["length"], string> = { short: "Short (1–2 pages)", medium: "Medium (3–5 pages)", long: "Long" };

function stageChip(d: DocItem, theme: PluginTheme): { label: string; color: string } {
  const round = d.rounds.length;
  switch (d.stage) {
    case "gathering":
      return { label: "Gathering", color: theme.colors.foregroundMuted };
    case "drafting":
      return { label: "Drafting", color: theme.colors.foregroundMuted };
    case "reviewing":
    case "fixing":
      return { label: `Auto-review ${Math.max(round, 1)}/${d.maxRounds}`, color: theme.colors.accent };
    case "perspectives":
      return { label: "Perspectives", color: theme.colors.accent };
    case "revising":
      return { label: "Revising", color: theme.colors.accent };
    case "publishing":
      return { label: "Publishing", color: theme.colors.accent };
    case "pulling":
      return { label: "Pulling the doc", color: theme.colors.accent };
    case "commenting":
      return { label: "Processing comments", color: theme.colors.accent };
    case "ready":
      return { label: "Ready for you", color: theme.colors.statusSuccess };
    case "failed":
      return { label: "Failed", color: theme.colors.statusDanger };
    case "stopped":
      return { label: "Stopped", color: theme.colors.foregroundMuted };
  }
}

function severityColor(f: DocFindingView, theme: PluginTheme): string {
  if (f.severity === "blocker") return theme.colors.statusDanger;
  if (f.severity === "high") return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

interface Form {
  title: string;
  type: DocItem["type"];
  audience: string;
  length: DocItem["length"];
  thinking: string;
  sources: string;
  existingDoc: string;
}

const EMPTY_FORM: Form = { title: "", type: "tech-design", audience: "", length: "short", thinking: "", sources: "", existingDoc: "" };

/** The docs page as a full-page screen. "Writer session" arranges the workspace with the page beside the chat. */
export function DocsScreen({ theme, layout, navigation }: PluginScreenProps) {
  return (
    <AgentOpenProvider navigation={navigation} pagePanelId="docs">
      <DocsPage theme={theme} layout={layout} openAgent={screenOpenAgent(navigation)} />
    </AgentOpenProvider>
  );
}

/** The docs page as a workspace panel: "Writer session" toggles the writer's chat pane beside it. */
export function DocsPanel({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const panes = useAgentPanes(workspaceId, tab.id);
  return (
    <AgentOpenProvider panes={panes}>
      <DocsPage theme={theme} layout={layout} openAgent={panes.toggle} />
    </AgentOpenProvider>
  );
}

function DocsPage({ theme, layout }: OrchestratorPageProps) {
  const { data, isLoading, error, refetch, isFetching } = useDocs();
  const queryClient = useQueryClient();
  const toast = useToast();
  const createCall = useRpc(docsCreateRpc);
  const resumeCall = useRpc(docsResumeRpc);
  const stopCall = useRpc(docsStopRpc);
  const hideCall = useRpc(docsHideRpc);
  const dismissCall = useRpc(docsDismissRpc);
  const draftCall = useRpc(docsDraftRpc);
  const diffCall = useRpc(docsDiffRpc);
  const reviseCall = useRpc(docsReviseRpc);
  const publishCall = useRpc(docsPublishRpc);
  const pullCall = useRpc(docsPullRpc);
  const commentsCall = useRpc(docsCommentsRpc);
  const [filter, setFilter] = useState<"active" | "all">("active");
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [ask, setAsk] = useState("");
  const [diffCommit, setDiffCommit] = useState<string | null>(null);
  const [showFixLog, setShowFixLog] = useState(false);
  const [showDraft, setShowDraft] = useState(true);

  const doc = selected ? (data?.items.find((d) => d.slug === selected) ?? null) : null;
  const draftQuery = useQuery({
    queryKey: [...KEY, "draft", selected, doc?.updatedAt],
    queryFn: () => draftCall({ slug: selected! }),
    enabled: !!selected,
  });
  const diffQuery = useQuery({
    queryKey: [...KEY, "diff", selected, diffCommit],
    queryFn: () => diffCall({ slug: selected!, commit: diffCommit! }),
    enabled: !!selected && !!diffCommit,
  });

  const pad = layout.compact ? 16 : 24;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const body = { color: theme.colors.foreground, fontSize: 14 };
  const heading = { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const };
  const inputStyle = {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  };
  const section = {
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 12,
    padding: layout.compact ? 12 : 16,
    gap: 8,
  };

  const all = data?.items ?? [];
  const items = filter === "active" ? all.filter((d) => !d.hidden) : all;

  async function act(fn: () => Promise<{ ok: boolean; message: string }>): Promise<boolean> {
    let ok = false;
    try {
      const result = await fn();
      ok = result.ok;
      toast.show(result.message, { variant: result.ok ? "success" : "warning" });
    } catch (e) {
      toast.error((e as Error).message);
    }
    await queryClient.invalidateQueries({ queryKey: KEY });
    return ok;
  }

  async function create() {
    setCreating(true);
    try {
      const result = await createCall({
        title: form.title,
        type: form.type,
        audience: form.audience,
        length: form.length,
        thinking: form.thinking,
        sources: form.sources.split("\n").map((s) => s.trim()).filter(Boolean),
        existingDoc: form.existingDoc.trim() || undefined,
      });
      toast.show(result.message, { variant: result.ok ? "success" : "warning" });
      if (result.ok) {
        setForm(EMPTY_FORM);
        setShowForm(false);
        if (result.slug) setSelected(result.slug);
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCreating(false);
      await queryClient.invalidateQueries({ queryKey: KEY });
    }
  }

  function field(label: string, value: string, onChange: (v: string) => void, opts: { placeholder?: string; multiline?: number } = {}) {
    return (
      <View style={{ gap: 4 }}>
        {label ? <Text style={{ ...muted, fontWeight: "600" }}>{label}</Text> : null}
        <TextInput
          value={value}
          onChangeText={onChange}
          placeholder={opts.placeholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline={!!opts.multiline}
          style={{ ...inputStyle, ...(opts.multiline ? { minHeight: opts.multiline, textAlignVertical: "top" as const } : {}) }}
        />
      </View>
    );
  }

  function choice<T extends string>(label: string, value: T, options: Array<[T, string]>, onChange: (v: T) => void) {
    return (
      <View style={{ gap: 4 }}>
        <Text style={{ ...muted, fontWeight: "600" }}>{label}</Text>
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {options.map(([v, l]) => (
            <Button key={v} theme={theme} label={l} primary={value === v} onPress={() => onChange(v)} />
          ))}
        </View>
      </View>
    );
  }

  function renderForm() {
    return (
      <View style={{ ...section, borderColor: theme.colors.accent, gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>New doc</Text>
        {field("Title", form.title, (title) => setForm((f) => ({ ...f, title })), { placeholder: "e.g. Autogen support for flattened attributes" })}
        {choice("Type", form.type, [["tech-design", "Tech design"], ["scope", "Scope"], ["free-form", "Free-form"]], (type) => setForm((f) => ({ ...f, type })))}
        {field("Audience", form.audience, (audience) => setForm((f) => ({ ...f, audience })), { placeholder: "e.g. the target team and its PM" })}
        {choice("Target length", form.length, [["short", LENGTH_LABEL.short], ["medium", LENGTH_LABEL.medium], ["long", LENGTH_LABEL.long]], (length) =>
          setForm((f) => ({ ...f, length })),
        )}
        {field("Your thinking", form.thinking, (thinking) => setForm((f) => ({ ...f, thinking })), {
          placeholder: "What you want to say: the problem, your recommendation, trade-offs, open questions. The writer expresses this; it doesn't replace it.",
          multiline: 160,
        })}
        {field("Sources (one per line)", form.sources, (sources) => setForm((f) => ({ ...f, sources })), {
          placeholder: "Google Docs, Jira keys or links, PRs, repos, local files",
          multiline: 80,
        })}
        {field("Start from an existing Google Doc (optional)", form.existingDoc, (existingDoc) => setForm((f) => ({ ...f, existingDoc })), { placeholder: "https://docs.google.com/document/d/…" })}
        <Text style={muted}>Its current content becomes the draft, so the writer reviews and improves the doc you already have. Changes are added back as suggested edits, never applied directly.</Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Button theme={theme} primary label={creating ? "Starting…" : "Start"} onPress={() => void create()} />
          <Button theme={theme} label="Cancel" onPress={() => setShowForm(false)} />
        </View>
      </View>
    );
  }

  function sizeLine(d: DocItem): string {
    const minutes = d.words ? Math.max(1, Math.round(d.words / WORDS_PER_MINUTE)) : null;
    const over = d.words !== null && d.words > d.targetWords.max;
    return `${d.words !== null ? `${d.words} words · ${minutes} min read · ` : ""}target ${d.targetWords.min}–${d.targetWords.max}${over ? " (over)" : ""}`;
  }

  function summaryLine(d: DocItem): string | null {
    if (d.stage !== "ready") return null;
    if (d.google) {
      const suggested = d.comments.filter((c) => c.action === "suggested").length;
      const what = d.google.imported ? "Picked up from Google Doc" : "Published";
      return `${what}${d.comments.length ? ` · ${d.comments.length} comment(s) processed, ${suggested} suggestion(s)` : ""}`;
    }
    const blockers = d.forYou.filter((f) => f.severity === "blocker").length;
    const parts = [
      d.forYou.length ? `${d.forYou.length} item(s) for you${blockers ? ` (${blockers} blocker${blockers === 1 ? "" : "s"})` : ""}` : "No open items",
      d.perspectives?.state === "done" ? `perspectives from ${d.perspectives.personas.length} readers` : d.perspectives?.state === "failed" ? "perspectives failed" : "",
    ].filter(Boolean);
    return parts.join(" · ");
  }

  // ---------- list ----------

  function renderCard(d: DocItem) {
    const chip = stageChip(d, theme);
    const running = RUNNING.includes(d.stage);
    const summary = summaryLine(d);
    return (
      <Pressable
        key={d.slug}
        accessibilityRole="button"
        onPress={() => setSelected(d.slug)}
        style={{
          ...section,
          borderColor: d.stage === "ready" ? theme.colors.statusSuccess : theme.colors.border,
          borderLeftWidth: d.stage === "ready" ? 4 : 1,
          opacity: d.hidden ? 0.6 : 1,
        }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={muted}>
              {TYPE_LABEL[d.type]}
              {d.audience ? ` · for ${d.audience}` : ""}
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{d.title}</Text>
            <Text style={muted}>
              {sizeLine(d)} · updated {timeAgo(d.updatedAt)}
            </Text>
          </View>
          <Chip label={chip.label} color={chip.color} theme={theme} />
        </View>
        {running && d.detail ? <Text style={muted}>{d.detail}…</Text> : null}
        {d.stage === "failed" && d.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{d.error}</Text> : null}
        {summary ? <Text style={body}>{summary}</Text> : null}
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          <Button theme={theme} primary={d.stage === "ready" && !d.google} label="Open" onPress={() => setSelected(d.slug)} />
          {d.google ? <Button theme={theme} primary label="Google Doc" onPress={() => void openExternalUrl(d.google!.url)} /> : null}
          {!running ? <Button theme={theme} label={d.hidden ? "Unhide" : "Hide"} onPress={() => void act(() => hideCall({ slug: d.slug, hidden: !d.hidden }))} /> : null}
        </View>
      </Pressable>
    );
  }

  // ---------- detail ----------

  function renderFinding(d: DocItem, f: DocFindingView) {
    return (
      <View key={f.id} style={{ gap: 6, borderLeftWidth: 3, borderLeftColor: severityColor(f, theme), paddingLeft: 10 }}>
        <Text style={{ ...muted, fontWeight: "600" }}>
          {f.severity === "blocker" ? "Blocker" : f.severity === "high" ? "High" : f.rule === "claims" ? "Unsupported claim" : f.severity} · {f.rule}
        </Text>
        <Text style={{ ...body, fontStyle: "italic" }}>“{f.quote}”</Text>
        <Text style={body}>{f.issue}</Text>
        {f.suggestion ? <Text style={muted}>Suggested: {f.suggestion}</Text> : null}
        {field("", instructions[f.id] ?? "", (v) => setInstructions((m) => ({ ...m, [f.id]: v })), {
          placeholder: f.rule === "claims" ? "e.g. measured in the Nov 2026 run: 42%, source go/link (or: cut it)" : "One line for the writer (optional), e.g. cut it, or move it to Open questions",
        })}
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Button
            theme={theme}
            primary
            label="Fix it"
            onPress={() => void act(() => reviseCall({ slug: d.slug, findingId: f.id, instruction: instructions[f.id] ?? "" }))}
          />
          <Button theme={theme} label="Dismiss" onPress={() => void act(() => dismissCall({ slug: d.slug, id: f.id }))} />
        </View>
      </View>
    );
  }

  function renderDiff(text: string) {
    // git --word-diff=plain: [-removed-] and {+added+}.
    const lines = text.split("\n").filter((l) => !l.startsWith("@@"));
    return (
      <View style={{ gap: 4 }}>
        {lines.map((line, i) => {
          const parts = line.split(/(\[-[\s\S]*?-\]|\{\+[\s\S]*?\+\})/g).filter(Boolean);
          if (!parts.some((p) => p.startsWith("[-") || p.startsWith("{+"))) return null;
          return (
            <Text key={i} style={{ ...body, fontSize: 13 }}>
              {parts.map((p, j) =>
                p.startsWith("[-") ? (
                  <Text key={j} style={{ color: theme.colors.statusDanger, textDecorationLine: "line-through" }}>
                    {p.slice(2, -2)}
                  </Text>
                ) : p.startsWith("{+") ? (
                  <Text key={j} style={{ color: theme.colors.statusSuccess }}>
                    {p.slice(2, -2)}
                  </Text>
                ) : (
                  <Text key={j} style={{ color: theme.colors.foregroundMuted }}>
                    {p}
                  </Text>
                ),
              )}
            </Text>
          );
        })}
      </View>
    );
  }

  function renderDetail(d: DocItem) {
    const chip = stageChip(d, theme);
    const running = RUNNING.includes(d.stage);
    const history = draftQuery.data?.history ?? [];
    const revisions = [...d.revisions].reverse().slice(0, 5);
    return (
      <>
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
          <Button
            theme={theme}
            label="← All docs"
            onPress={() => {
              setSelected(null);
              setDiffCommit(null);
            }}
          />
          <View style={{ flex: 1 }} />
          <Button theme={theme} label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
        </View>

        <View style={section}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, alignItems: "flex-start" }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={muted}>
                {TYPE_LABEL[d.type]}
                {d.audience ? ` · for ${d.audience}` : ""}
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "600" }}>{d.title}</Text>
              <Text style={muted}>
                {sizeLine(d)} · {d.rounds.length} review round{d.rounds.length === 1 ? "" : "s"}
              </Text>
            </View>
            <Chip label={chip.label} color={chip.color} theme={theme} />
          </View>
          {running && d.detail ? <Text style={muted}>{d.detail}…</Text> : null}
          {d.queue.length ? <Text style={muted}>{d.queue.length} step(s) queued; each runs when the one before it finishes.</Text> : null}
          {d.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{d.error}</Text> : null}
          <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
            {running ? <Button theme={theme} label="Stop" onPress={() => void act(() => stopCall({ slug: d.slug }))} /> : null}
            {d.stage === "failed" || d.stage === "stopped" ? (
              <Button theme={theme} primary label="Resume" onPress={() => void act(() => resumeCall({ slug: d.slug }))} />
            ) : null}
            {(d.stage === "ready" || running) && !d.google ? (
              <Button theme={theme} primary label="Publish to Google Docs" onPress={() => void act(() => publishCall({ slug: d.slug }))} />
            ) : null}
            {d.google && (d.stage === "ready" || running) ? (
              <Button theme={theme} primary label="Suggest changes" onPress={() => void act(() => publishCall({ slug: d.slug }))} />
            ) : null}
            {d.google ? <Button theme={theme} primary label="Open Google Doc" onPress={() => void openExternalUrl(d.google!.url)} /> : null}
            {d.google ? <Button theme={theme} label="Process comments" onPress={() => void act(() => commentsCall({ slug: d.slug }))} /> : null}
            {d.google ? <Button theme={theme} label="Pull from Google Doc" onPress={() => void act(() => pullCall({ slug: d.slug }))} /> : null}
            {d.stage === "ready" && !d.google ? <Button theme={theme} label="Run review again" onPress={() => void act(() => resumeCall({ slug: d.slug }))} /> : null}
            {d.writerId ? <AgentOpenButton theme={theme} agentId={d.writerId} label="Writer session" /> : null}
            <Button theme={theme} label="Folder" onPress={() => void openExternalUrl(`file://${d.dir}`)} />
          </View>
        </View>

        {d.google ? (
          <View style={section}>
            <Text style={heading}>Google Doc comments</Text>
            <Text style={muted}>
              {d.google.imported ? `Picked up ${timeAgo(d.google.publishedAt)}; the draft started from this doc's content.` : `Published ${timeAgo(d.google.publishedAt)}.`}{" "}
              {d.commentsProcessedAt ? `Comments last processed ${timeAgo(d.commentsProcessedAt)}.` : "When reviewers have commented, press Process comments."} The writer makes suggested edits; you accept them and resolve the comments in the doc (the connector can't reply to comments). Edits you make in the doc yourself are authoritative: <Text style={{ fontWeight: "600" }}>Pull from Google Doc</Text> brings them into the draft, and any later suggestion works from them.
            </Text>
            {[...d.comments].reverse().map((c) => (
              <View key={`${c.commentId}-${c.at}`} style={{ gap: 2, borderLeftWidth: 3, borderLeftColor: c.action === "suggested" ? theme.colors.statusSuccess : theme.colors.border, paddingLeft: 10 }}>
                <Text style={muted}>
                  {c.author || "Reviewer"} · {c.action === "suggested" ? "suggested edit made" : "not changed"} · {timeAgo(c.at)}
                </Text>
                {c.quote ? <Text style={{ ...body, fontStyle: "italic" }}>“{c.quote}”</Text> : null}
                <Text style={body}>{c.comment}</Text>
                <Text style={muted}>{c.explanation}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {d.forYou.length > 0 ? (
          <View style={section}>
            <Text style={heading}>For you ({d.forYou.length})</Text>
            <Text style={muted}>Never fixed automatically: these need your judgment or facts only you have.</Text>
            {d.forYou.map((f) => renderFinding(d, f))}
          </View>
        ) : null}

        {d.perspectives ? (
          <View style={section}>
            <Text style={heading}>Perspectives</Text>
            {d.perspectives.personas.length ? <Text style={muted}>Readers: {d.perspectives.personas.map((p) => p.name).join(", ")}</Text> : null}
            {d.perspectives.state === "running" ? <Text style={muted}>Readers are reviewing…</Text> : null}
            {d.perspectives.state === "failed" ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{d.perspectives.error}</Text> : null}
            {d.perspectives.synthesis ? <Markdown>{d.perspectives.synthesis}</Markdown> : null}
            {d.perspectives.state === "done" ? <Text style={muted}>Reported only, never applied. Individual reviews are in perspectives.md.</Text> : null}
          </View>
        ) : null}

        <View style={section}>
          <Text style={heading}>Ask the writer</Text>
          {field("", ask, setAsk, { placeholder: "e.g. Move the trade-offs table above the design section, or: why did you cut the rollout section?", multiline: 60 })}
          <Button
            theme={theme}
            primary
            label="Send"
            onPress={() => void act(() => reviseCall({ slug: d.slug, instruction: ask })).then((ok) => ok && setAsk(""))}
          />
          {revisions.map((r) => (
            <View key={r.at} style={{ gap: 2, borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 8 }}>
              <Text style={muted}>
                {r.quote ? `Fix it: “${r.quote.slice(0, 60)}”` : "You asked"} · {timeAgo(r.at)}
                {r.state === "running" ? " · working…" : r.state === "queued" ? " · queued" : r.state === "skipped" ? " · skipped" : r.state === "failed" ? " · failed" : ""}
              </Text>
              {r.instruction ? <Text style={body}>{r.instruction}</Text> : null}
              {r.reply ? <Markdown>{r.reply}</Markdown> : null}
            </View>
          ))}
        </View>

        <View style={section}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={heading}>Draft</Text>
            <Button theme={theme} label={showDraft ? "Hide" : "Show"} onPress={() => setShowDraft((v) => !v)} />
          </View>
          {history.length > 1 ? (
            <View style={{ gap: 4 }}>
              <Text style={muted}>What changed:</Text>
              <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                {history.slice(0, -1).map((h) => (
                  <Button key={h.commit} theme={theme} label={h.subject.slice(0, 40)} primary={diffCommit === h.commit} onPress={() => setDiffCommit(diffCommit === h.commit ? null : h.commit)} />
                ))}
              </View>
            </View>
          ) : null}
          {diffCommit ? (
            <View style={{ backgroundColor: theme.colors.surface0, borderRadius: 8, padding: 12 }}>
              {diffQuery.isLoading ? <Text style={muted}>Loading changes…</Text> : renderDiff(diffQuery.data?.diff ?? "")}
            </View>
          ) : null}
          {showDraft ? (
            <View style={{ backgroundColor: theme.colors.surface0, borderRadius: 8, padding: 12 }}>
              {draftQuery.isLoading ? <Text style={muted}>Loading draft…</Text> : <Markdown>{draftQuery.data?.markdown ?? "_No draft yet._"}</Markdown>}
            </View>
          ) : null}
        </View>

        {d.rounds.length > 0 ? (
          <View style={section}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={heading}>Auto-review</Text>
              <Button theme={theme} label={showFixLog ? "Hide fix log" : "Show fix log"} onPress={() => setShowFixLog((v) => !v)} />
            </View>
            {d.rounds.map((r) => (
              <View key={r.n} style={{ gap: 2 }}>
                <Text style={muted}>
                  Round {r.n}: {r.valeAlerts} Vale, {r.findings} review finding(s), {r.autoFixed} fixed automatically, {r.forYou} for you · {r.words} words
                </Text>
                {showFixLog && r.fixLog ? <Markdown>{r.fixLog}</Markdown> : null}
              </View>
            ))}
          </View>
        ) : null}
      </>
    );
  }

  if (doc) {
    return (
      <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
        {renderDetail(doc)}
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: pad, gap: 12 }}>
      <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <View style={{ flexDirection: "row", gap: 6, flex: 1 }}>
          <Button theme={theme} label="Active" primary={filter === "active"} onPress={() => setFilter("active")} />
          <Button theme={theme} label="All" primary={filter === "all"} onPress={() => setFilter("all")} />
        </View>
        <Button theme={theme} label={isFetching ? "Refreshing…" : "Refresh"} onPress={() => void refetch()} />
        {!showForm ? <Button theme={theme} primary label="New doc" onPress={() => setShowForm(true)} /> : null}
      </View>
      {data && !data.valeInstalled ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 13 }}>Vale is not installed, so docs can't be linted. Run: brew install vale</Text>
      ) : null}
      {showForm ? renderForm() : null}
      {isLoading ? <Text style={muted}>Loading docs…</Text> : null}
      {error ? <Text style={{ color: theme.colors.statusDanger }}>{(error as Error).message}</Text> : null}
      {!isLoading && !error && items.length === 0 && !showForm ? (
        <Text style={muted}>No docs yet. Start one with New doc: agents gather your sources, draft, and review it against your writing rules.</Text>
      ) : null}
      {items.map((d) => renderCard(d))}
    </ScrollView>
  );
}

export function DocsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const enabled = useFeature("docs");
  const { data } = useDocs();
  const ready = data?.items.filter((d) => d.stage === "ready" && !d.hidden).length ?? 0;
  if (!enabled) return null;
  return (
    <SidebarRow
      icon="FileText"
      active={currentScreen?.screenId === "docs"}
      onPress={() => openScreen({ screenId: "docs" })}
      trailing={
        ready > 0 ? (
          <View style={{ backgroundColor: theme.colors.accent, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{ready}</Text>
          </View>
        ) : undefined
      }
    />
  );
}
