import { useFeature } from "./settings";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Markdown, SidebarRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import {
  docsCreateRpc,
  docsDismissRpc,
  docsDraftRpc,
  docsHideRpc,
  docsListRpc,
  docsResumeRpc,
  docsStopRpc,
  type DocFindingView,
  type DocItem,
} from "../shared/contracts";
import { Button, Chip, timeAgo } from "./reviews";

const KEY = ["orchestrator", "docs"];
const RUNNING = ["gathering", "drafting", "reviewing", "fixing"];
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

export function DocsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const { data, isLoading, error, refetch, isFetching } = useDocs();
  const queryClient = useQueryClient();
  const toast = useToast();
  const createCall = useRpc(docsCreateRpc);
  const resumeCall = useRpc(docsResumeRpc);
  const stopCall = useRpc(docsStopRpc);
  const hideCall = useRpc(docsHideRpc);
  const dismissCall = useRpc(docsDismissRpc);
  const draftCall = useRpc(docsDraftRpc);
  const [filter, setFilter] = useState<"active" | "all">("active");
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [draftOpen, setDraftOpen] = useState<string | null>(null);
  const draftQuery = useQuery({
    queryKey: [...KEY, "draft", draftOpen],
    queryFn: () => draftCall({ slug: draftOpen! }),
    enabled: !!draftOpen,
  });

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

  const all = data?.items ?? [];
  const items = filter === "active" ? all.filter((d) => !d.hidden) : all;

  async function act(fn: () => Promise<{ ok: boolean; message: string }>) {
    try {
      const result = await fn();
      toast.show(result.message, { variant: result.ok ? "success" : "warning" });
    } catch (e) {
      toast.error((e as Error).message);
    }
    await queryClient.invalidateQueries({ queryKey: KEY });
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
        if (result.slug) setExpanded((e) => ({ ...e, [result.slug!]: true }));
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
        <Text style={{ ...muted, fontWeight: "600" }}>{label}</Text>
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
      <View style={{ backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.accent, borderRadius: 12, padding: layout.compact ? 12 : 16, gap: 12 }}>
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
        {field("Existing Google Doc (optional)", form.existingDoc, (existingDoc) => setForm((f) => ({ ...f, existingDoc })), { placeholder: "https://docs.google.com/document/d/…" })}
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Button theme={theme} primary label={creating ? "Starting…" : "Start"} onPress={() => void create()} />
          <Button theme={theme} label="Cancel" onPress={() => setShowForm(false)} />
        </View>
      </View>
    );
  }

  function renderFinding(d: DocItem, f: DocFindingView) {
    return (
      <View key={f.id} style={{ gap: 4, borderLeftWidth: 3, borderLeftColor: severityColor(f, theme), paddingLeft: 10 }}>
        <Text style={{ ...muted, fontWeight: "600" }}>
          {f.severity === "blocker" ? "Blocker" : f.severity === "high" ? "High" : f.rule === "claims" ? "Unsupported claim" : f.severity} · {f.rule}
        </Text>
        <Text style={{ ...body, fontStyle: "italic" }}>“{f.quote}”</Text>
        <Text style={body}>{f.issue}</Text>
        {f.suggestion ? <Text style={muted}>Suggested: {f.suggestion}</Text> : null}
        <Button theme={theme} label="Dismiss" onPress={() => void act(() => dismissCall({ slug: d.slug, id: f.id }))} />
      </View>
    );
  }

  function renderCard(d: DocItem) {
    const chip = stageChip(d, theme);
    const running = RUNNING.includes(d.stage);
    const open = expanded[d.slug] ?? d.stage === "ready";
    const minutes = d.words ? Math.max(1, Math.round(d.words / WORDS_PER_MINUTE)) : null;
    const overTarget = d.words !== null && d.words > d.targetWords.max;
    const blockers = d.forYou.filter((f) => f.severity === "blocker").length;
    return (
      <View
        key={d.slug}
        style={{
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: d.stage === "ready" ? theme.colors.statusSuccess : theme.colors.border,
          borderLeftWidth: d.stage === "ready" ? 4 : 1,
          opacity: d.hidden ? 0.6 : 1,
          borderRadius: 12,
          padding: layout.compact ? 12 : 16,
          gap: 8,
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
              {d.words !== null ? `${d.words} words · ${minutes} min read · ` : ""}
              target {d.targetWords.min}–{d.targetWords.max}
              {overTarget ? " (over)" : ""} · updated {timeAgo(d.updatedAt)}
            </Text>
          </View>
          <Chip label={chip.label} color={chip.color} theme={theme} />
        </View>

        {running && d.detail ? <Text style={muted}>{d.detail}…</Text> : null}
        {d.stage === "failed" && d.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{d.error}</Text> : null}
        {d.stage === "ready" ? (
          <Text style={body}>
            {d.forYou.length
              ? `${d.forYou.length} item(s) for you${blockers ? `, ${blockers} blocker(s)` : ""}. Everything else was fixed automatically.`
              : "No open items. Read the draft and decide what to change."}
          </Text>
        ) : null}

        {open && d.forYou.length > 0 ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>For you</Text>
            {d.forYou.map((f) => renderFinding(d, f))}
          </View>
        ) : null}

        {open && d.rounds.length > 0 ? (
          <View style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Auto-review</Text>
            {d.rounds.map((r) => (
              <Text key={r.n} style={muted}>
                Round {r.n}: {r.valeAlerts} Vale, {r.findings} review finding(s), {r.autoFixed} fixed automatically, {r.forYou} for you · {r.words} words
              </Text>
            ))}
          </View>
        ) : null}

        {draftOpen === d.slug ? (
          <View style={{ backgroundColor: theme.colors.surface0, borderRadius: 8, padding: 12 }}>
            {draftQuery.isLoading ? <Text style={muted}>Loading draft…</Text> : <Markdown>{draftQuery.data?.markdown ?? "_No draft yet._"}</Markdown>}
          </View>
        ) : null}

        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {d.words !== null ? (
            <Button theme={theme} primary={d.stage === "ready"} label={draftOpen === d.slug ? "Hide draft" : "Read draft"} onPress={() => setDraftOpen(draftOpen === d.slug ? null : d.slug)} />
          ) : null}
          {d.forYou.length > 0 || d.rounds.length > 0 ? (
            <Button theme={theme} label={open ? "Collapse" : "Details"} onPress={() => setExpanded((e) => ({ ...e, [d.slug]: !open }))} />
          ) : null}
          {running ? <Button theme={theme} label="Stop" onPress={() => void act(() => stopCall({ slug: d.slug }))} /> : null}
          {d.stage === "failed" || d.stage === "stopped" ? (
            <Button theme={theme} primary label="Resume" onPress={() => void act(() => resumeCall({ slug: d.slug }))} />
          ) : null}
          {d.stage === "ready" ? <Button theme={theme} label="Run review again" onPress={() => void act(() => resumeCall({ slug: d.slug }))} /> : null}
          {d.writerId && navigation ? (
            <Button theme={theme} label="Writer session" onPress={() => navigation.openAgent({ agentId: d.writerId!, focusHost: navigation.supportsFocusHost || undefined })} />
          ) : null}
          <Button theme={theme} label="Folder" onPress={() => void openExternalUrl(`file://${d.dir}`)} />
          {!running ? <Button theme={theme} label={d.hidden ? "Unhide" : "Hide"} onPress={() => void act(() => hideCall({ slug: d.slug, hidden: !d.hidden }))} /> : null}
        </View>
      </View>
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
