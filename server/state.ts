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
  /** Set while no reviewer was started because the repo is not a Paseo project; agentId is "". */
  pending?: "not-in-paseo";
  /** Workspace the plugin created for this review (worktree), archived on merge/close. */
  workspaceId?: string;
  /** Set once the PR closed and the reviewer + workspace were archived (≈ when it closed). */
  cleanedAt?: string;
  /** Final GitHub state, saved at cleanup so finished PRs are never fetched again. */
  finalPrState?: "MERGED" | "CLOSED";
  /** Hidden by the user ("Hide" / "Clear closed"); kept until pruning so stats still count it. */
  hiddenAt?: string;
  /** Number of reviews run for this PR (1 = initial). */
  reviewCount?: number;
  /** The user's own latest submitted review state on GitHub, for calibration. */
  myAction?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  /** Draft (pending) GitHub review created from the findings. */
  draft?: { state: "drafting" | "drafted" | "failed"; url?: string; message?: string; at: string };
}

/** A PR opened by an implementer agent and watched by it. */
export interface BabysatEntry {
  agentId: string;
  workspaceId: string | null;
  url: string;
  repo: string;
  number: number;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN";
  isDraft: boolean;
  ci: "SUCCESS" | "FAILURE" | "PENDING" | "NONE";
  headSha: string;
  unaddressed: number | null;
  /** Consecutive pushes made while checks were failing. */
  ciFixAttempts: number;
  ciLimitNotified?: boolean;
  closedNotified?: boolean;
  updatedAt: string;
}

export interface PollerState {
  /** Keyed by "owner/repo#number". */
  reviewed: Record<string, ReviewedEntry>;
  /** Keyed by implementer agent id. */
  babysat: Record<string, BabysatEntry>;
  /** Reviewer-vs-you agreement for entries already pruned. */
  calibration: { compared: number; agreed: number };
}

export async function loadState(): Promise<PollerState> {
  try {
    const parsed = JSON.parse(await readFile(STATE_FILE, "utf8")) as Partial<PollerState>;
    return {
      reviewed: parsed.reviewed ?? {},
      babysat: parsed.babysat ?? {},
      calibration: parsed.calibration ?? { compared: 0, agreed: 0 },
    };
  } catch {
    return { reviewed: {}, babysat: {}, calibration: { compared: 0, agreed: 0 } };
  }
}

/** Serialize read-modify-write cycles within this process. */
let queue: Promise<unknown> = Promise.resolve();

export function updateState<T>(mutate: (state: PollerState) => T | Promise<T>): Promise<T> {
  const next = queue.then(async () => {
    const state = await loadState();
    const result = await mutate(state);
    await saveState(state);
    return result;
  });
  queue = next.catch(() => undefined);
  return next;
}

export async function updateEntry(key: string, patch: Partial<ReviewedEntry> | ((e: ReviewedEntry) => void)): Promise<void> {
  await updateState((state) => {
    const entry = state.reviewed[key];
    if (!entry) return;
    if (typeof patch === "function") patch(entry);
    else Object.assign(entry, patch);
  });
}

export async function saveState(state: PollerState): Promise<void> {
  await mkdir(STATE_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

const AGREE: Record<string, string> = { APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED" };

export function agrees(entry: ReviewedEntry): boolean | null {
  if (!entry.suggestedAction || !entry.myAction) return null;
  return AGREE[entry.suggestedAction] === entry.myAction;
}

/** Deletes reviews closed more than `days` ago (and closed babysat PRs), folding agreement into totals. */
export async function pruneClosed(days: number): Promise<number> {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return updateState((state) => {
    let pruned = 0;
    for (const [key, entry] of Object.entries(state.reviewed)) {
      if (!entry.cleanedAt || new Date(entry.cleanedAt).getTime() > cutoff) continue;
      const agreed = agrees(entry);
      if (agreed !== null) {
        state.calibration.compared += 1;
        if (agreed) state.calibration.agreed += 1;
      }
      delete state.reviewed[key];
      pruned += 1;
    }
    for (const [id, entry] of Object.entries(state.babysat)) {
      if (entry.state !== "OPEN" && new Date(entry.updatedAt).getTime() <= cutoff) {
        delete state.babysat[id];
        pruned += 1;
      }
    }
    return pruned;
  });
}
