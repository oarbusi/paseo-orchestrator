import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Text } from "react-native";
import { orchestratorSettings } from "../shared/settings";

type Values = ReturnType<(typeof orchestratorSettings)["schema"]["parse"]>;
type FeatureKey = keyof Values["features"];

const FEATURES: Array<{ key: FeatureKey; label: string; hint: string }> = [
  { key: "prReviews", label: "PR reviews", hint: "Review PRs where you are a requested reviewer; re-review on new pushes; clean up when merged." },
  { key: "reviewLoop", label: "Review loop", hint: "Implementer agents are reviewed automatically before they open a draft PR, then babysat." },
  {
    key: "tagManualImplementerSessions",
    label: "Loop for sessions I start with the Implementer profile",
    hint: "Off: only agents the plugin starts (or labeled role=implementer) join the loop.",
  },
  { key: "nonEpic", label: "Non-epic page", hint: "Triage the Ready for Work queue and start tickets." },
  { key: "oncall", label: "On-call page", hint: "HELP queue, dashboard sections and one-click actions while you are on call." },
  { key: "notifications", label: "macOS notifications", hint: "Review ready, implementer needs you, CI limit, PR merged…" },
];

/** Sidebar entries hide themselves when their feature is off. */
export function useFeature(key: FeatureKey): boolean {
  const s = useSettings(orchestratorSettings);
  return s.status === "ready" ? s.values.features[key] : true;
}

export function OrchestratorSettings({ theme }: PluginSurfaceProps) {
  const s = useSettings(orchestratorSettings);
  const toast = useToast();
  const refs = {
    implementer: useRef<SettingsInputHandle | null>(null),
    reviewer: useRef<SettingsInputHandle | null>(null),
    researcher: useRef<SettingsInputHandle | null>(null),
    planner: useRef<SettingsInputHandle | null>(null),
    reposDir: useRef<SettingsInputHandle | null>(null),
    scratchDir: useRef<SettingsInputHandle | null>(null),
    noWorktreeRepos: useRef<SettingsInputHandle | null>(null),
  };

  if (s.status === "loading") return <Text style={{ color: theme.colors.foregroundMuted }}>Loading…</Text>;
  if (s.status === "error") return <Text style={{ color: theme.colors.statusDanger }}>{String(s.error)}</Text>;
  if (s.status === "invalid") {
    return (
      <SettingsSection title="Settings">
        <SettingsCard>
          <SettingsAction label="Stored settings are invalid" hint={String(s.error)} actionLabel="Reset to defaults" onPress={() => void s.reset()} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const values = s.values;

  async function saveFeature(key: FeatureKey, value: boolean) {
    if (s.status !== "ready") return;
    const ok = await s.save({ ...values, features: { ...values.features, [key]: value } }, s.revision);
    if (!ok) toast.error(s.saveError ? String(s.saveError) : "Could not save.");
  }

  async function saveText() {
    if (s.status !== "ready") return;
    const text = (k: keyof typeof refs, fallback: string) => refs[k].current?.getText().trim() || fallback;
    const next: Values = {
      ...values,
      profiles: {
        implementer: text("implementer", "Implementer"),
        reviewer: text("reviewer", "Reviewer"),
        researcher: text("researcher", "Researcher"),
        planner: text("planner", "Planner"),
      },
      paths: { reposDir: text("reposDir", "~/Documents/repositories"), scratchDir: refs.scratchDir.current?.getText().trim() ?? "" },
      noWorktreeRepos: (refs.noWorktreeRepos.current?.getText() ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean),
    };
    const ok = await s.save(next, s.revision);
    if (ok) toast.show("Settings saved", { variant: "success" });
    else toast.error(s.saveError ? String(s.saveError) : "Could not save.");
  }

  return (
    <>
      <SettingsSection title="Features">
        <SettingsCard>
          {FEATURES.map((f) => (
            <SettingsSwitch
              key={f.key}
              label={f.label}
              hint={f.hint}
              value={values.features[f.key]}
              disabled={s.saving || (f.key === "tagManualImplementerSessions" && !values.features.reviewLoop)}
              onValueChange={(v) => void saveFeature(f.key, v)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Agent profiles" info="Names of your Paseo agent profiles (Settings → host → Agents → Agent profiles) used for each role.">
        <SettingsCard>
          <SettingsInput ref={refs.implementer} label="Implementer" hint="Writes code, opens draft PRs, babysits them." initialValue={values.profiles.implementer} onChangeText={() => {}} />
          <SettingsInput ref={refs.reviewer} label="Reviewer" hint="Read-only reviews (a cheap model works well)." initialValue={values.profiles.reviewer} onChangeText={() => {}} />
          <SettingsInput ref={refs.researcher} label="Researcher" hint="Read-only triage and analysis." initialValue={values.profiles.researcher} onChangeText={() => {}} />
          <SettingsInput ref={refs.planner} label="Planner" hint="Plans 'needs detail' tickets before implementing." initialValue={values.profiles.planner} onChangeText={() => {}} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Folders and repos">
        <SettingsCard>
          <SettingsInput ref={refs.reposDir} label="Clones directory" hint="Where your git clones live; new clones go here too." initialValue={values.paths.reposDir} onChangeText={() => {}} />
          <SettingsInput
            ref={refs.scratchDir}
            label="Scratch directory"
            hint="Where agents without a checkout run. Empty: inside the plugin's data directory."
            initialValue={values.paths.scratchDir}
            placeholder="~/.paseo/paseo-orchestrator/scratch"
            onChangeText={() => {}}
          />
          <SettingsInput
            ref={refs.noWorktreeRepos}
            label="Repos without worktrees"
            hint="Comma-separated owner/name. Too large for worktrees: diff-only reviews, no babysitting."
            initialValue={values.noWorktreeRepos.join(", ")}
            onChangeText={() => {}}
          />
          <SettingsAction label="Save profiles and folders" actionLabel={s.saving ? "Saving…" : "Save"} disabled={s.saving} onPress={() => void saveText()} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Setup">
        <SettingsCard>
          <SettingsRow label="GitHub" hint="Uses your gh CLI login (gh auth status)." />
          <SettingsRow label="Jira" hint={'Personal Access Token in the macOS Keychain: security add-generic-password -s paseo-jira -a "$USER" -w'} />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
