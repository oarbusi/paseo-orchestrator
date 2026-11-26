import { mkdir, readFile, writeFile } from "node:fs/promises";
import { STATE_DIR, STATE_FILE } from "./config";

export interface ReviewedEntry {
  headSha: string | null;
  agentId: string;
  at: string;
  title?: string;
  author?: string;
  url?: string;
  /** Parsed from the reviewer's final message once it finishes. */
  suggestedAction?: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  summary?: string;
  seenAt?: string;
}

export interface PollerState {
  /** Keyed by "owner/repo#number". */
  reviewed: Record<string, ReviewedEntry>;
}

export async function loadState(): Promise<PollerState> {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, "utf8")) as Partial<PollerState>;
    return { reviewed: parsed.reviewed ?? {} };
  } catch {
    return { reviewed: {} };
  }
}

export async function saveState(state: PollerState): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}
