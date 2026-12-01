import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { orchestratorSettings } from "../shared/settings";

type Values = ReturnType<(typeof orchestratorSettings)["schema"]["parse"]>;

let current: Values = orchestratorSettings.schema.parse({});

/** Loads the user's settings and keeps them current. Call once from the server entry. */
export function initSettings(server: PluginServerContext): () => void {
  const handle = server.registerSettings(orchestratorSettings);
  void handle.read().then((state) => {
    if (state.status === "ready") current = state.values as Values;
  });
  return handle.subscribe((state) => {
    if (state.status === "ready") current = state.values as Values;
  });
}

export function settings(): Values {
  return current;
}

function expand(path: string): string {
  return path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
}

export function reposDir(): string {
  return expand(current.paths.reposDir || "~/Documents/repositories");
}

export function scratchDir(): string {
  const dir = current.paths.scratchDir ? expand(current.paths.scratchDir) : join(homedir(), ".paseo", "paseo-orchestrator", "scratch");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function profileName(role: "implementer" | "reviewer" | "researcher" | "planner" | "writer"): string {
  return current.profiles[role];
}

export function worktreesAllowed(nameWithOwner: string): boolean {
  return !current.noWorktreeRepos.some((r) => r.trim().toLowerCase() === nameWithOwner.toLowerCase());
}

export function feature(name: keyof Values["features"]): boolean {
  return current.features[name];
}

export function writingDir(): string {
  const dir = expand(current.paths.writingDir || "~/Documents/writing-docs");
  mkdirSync(dir, { recursive: true });
  return dir;
}
