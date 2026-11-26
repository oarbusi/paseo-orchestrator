import type { PaseoApi } from "@getpaseo/client";

export interface Profile {
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

export async function findProfile(paseo: PaseoApi, name: string): Promise<Profile | null> {
  const { config } = await paseo.config.get();
  const profiles = ((config as { agentProfiles?: Profile[] }).agentProfiles ?? []) as Profile[];
  return profiles.find((p) => p.name.toLowerCase() === name.toLowerCase()) ?? null;
}

/** `provider/model` string accepted by agents.create. */
export function providerString(profile: Profile): string {
  return profile.model ? `${profile.provider}/${profile.model}` : profile.provider;
}

export function agentConfigFromProfile(profile: Profile) {
  return {
    provider: providerString(profile),
    modeId: profile.modeId,
    thinkingOptionId: profile.thinkingOptionId,
  };
}
