/**
 * Extracts the JSON object an agent was asked to return, tolerating prose, several code blocks, and
 * braces inside strings. Prefers the last ```json block; otherwise scans for balanced objects and
 * returns the last one that parses (optionally containing `requiredKey`).
 */
export function extractJsonObject(text: string, requiredKey?: string): Record<string, unknown> {
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates: Array<Record<string, unknown>> = [];
  for (const source of [...blocks.reverse(), text]) {
    for (const raw of balancedObjects(source)) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) candidates.push(parsed as Record<string, unknown>);
      } catch {
        // not JSON; keep scanning
      }
    }
    const match = candidates.filter((c) => !requiredKey || requiredKey in c).pop();
    if (match) return match;
  }
  throw new Error("The agent did not return a valid JSON object.");
}

/** Top-level {...} spans, skipping braces inside JSON strings. */
function balancedObjects(source: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) out.push(source.slice(start, i + 1));
    }
  }
  return out;
}
