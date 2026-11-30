import { tryRun } from "./exec";
import { feature } from "./settings";

const recent = new Map<string, number>();
const DEDUPE_MS = 10 * 60 * 1000;

/**
 * macOS notification for things that need the user. `key` dedupes repeats for 10 minutes.
 * Values are passed as AppleScript arguments, never interpolated into the script.
 */
export async function notify(title: string, message: string, key?: string): Promise<void> {
  if (process.platform !== "darwin" || !feature("notifications")) return;
  const dedupeKey = key ?? `${title}\0${message}`;
  const last = recent.get(dedupeKey);
  if (last && Date.now() - last < DEDUPE_MS) return;
  recent.set(dedupeKey, Date.now());
  await tryRun("osascript", [
    "-e",
    "on run argv",
    "-e",
    'display notification (item 2 of argv) with title "Paseo" subtitle (item 1 of argv)',
    "-e",
    "end run",
    title,
    message.length > 200 ? `${message.slice(0, 197)}…` : message,
  ]);
}
