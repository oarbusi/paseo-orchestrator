import { tryRun } from "../exec";
import { loadState, type DocEntry } from "../state";
import type { DocItem } from "../../shared/contracts";

const TARGET_WORDS: Record<DocEntry["length"], { min: number; max: number }> = {
  short: { min: 400, max: 900 },
  medium: { min: 900, max: 2000 },
  long: { min: 2000, max: 4000 },
};

let valeChecked: boolean | null = null;

export async function docsList(): Promise<{ items: DocItem[]; valeInstalled: boolean }> {
  if (valeChecked === null || !valeChecked) valeChecked = (await tryRun("vale", ["--version"])) !== null;
  const docs = Object.values((await loadState()).docs).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    valeInstalled: valeChecked,
    items: docs.map((d) => ({
      slug: d.slug,
      title: d.title,
      type: d.type,
      audience: d.audience,
      length: d.length,
      stage: d.stage,
      detail: d.detail ?? null,
      error: d.error ?? null,
      rounds: d.rounds,
      maxRounds: d.maxRounds,
      words: d.words ?? null,
      targetWords: TARGET_WORDS[d.length],
      forYou: d.forYou,
      dir: d.dir,
      writerId: d.agents.writer ?? null,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      hidden: !!d.hiddenAt,
      perspectives: d.perspectives ?? null,
      revisions: d.revisions ?? [],
      queue: (d.queue ?? []).map((j) => ({ at: j.at, kind: j.kind })),
      google: d.google ?? null,
      comments: d.comments ?? [],
      commentsProcessedAt: d.commentsProcessedAt ?? null,
    })),
  };
}
