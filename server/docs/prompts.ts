import type { DocEntry, DocFinding } from "../state";

const LENGTHS: Record<DocEntry["length"], string> = {
  short: "short: about 1–2 pages (≈400–900 words)",
  medium: "medium: about 3–5 pages (≈900–2,000 words)",
  long: "long: up to about 10 pages (≈2,000–4,000 words); only as long as the content needs",
};

const TYPES: Record<DocEntry["type"], string> = {
  "tech-design": "Technical design",
  scope: "Scope document",
  "free-form": "Free-form document",
};

export function briefMarkdown(doc: DocEntry): string {
  return [
    `# ${doc.title}`,
    "",
    `- **Type:** ${TYPES[doc.type]}`,
    `- **Audience:** ${doc.audience || "(not given)"}`,
    `- **Target length:** ${LENGTHS[doc.length]}`,
    doc.existingDoc ? `- **Existing Google Doc:** ${doc.existingDoc}` : "",
    "",
    "## Author's thinking",
    "",
    doc.thinking.trim() || "(none given)",
    "",
    "## Sources",
    "",
    ...(doc.sources.length ? doc.sources.map((s) => `- ${s}`) : ["(none given)"]),
    "",
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
}

export function gatherPrompt(doc: DocEntry, prefetched: string): string {
  return `You are gathering source material for a document. Do not write the document.

The brief is in brief.md in your working directory. Read it first.

For every source listed in the brief, read it and extract the facts relevant to this document:
- Google Docs / Drive links: use the Google Docs and Google Drive tools (search for them with ToolSearch, e.g. "google docs read").
- GitHub PRs, issues and repos: read-only gh commands (gh pr view, gh pr diff, gh issue view, gh api without -X/-f/-F).
- Local files and folders: read them.
- Other web pages: fetch them if you have a tool for it.
${prefetched ? `\nSome sources were already fetched for you (below); use them instead of fetching again.\n\n${prefetched}\n` : ""}
Reply with only the content of sources.md, in a \`\`\`markdown code block, in this format:

# Sources

## <source title> (<link or path>)
- <fact relevant to the doc>. (<where in the source: section, line, comment>)
- "<exact quote for any number, date, decision or commitment>"

## Could not read
- <link>: <why>

Rules:
- Write in English, whatever language the sources use.
- Only facts that are in the sources. Never invent, infer numbers, or fill gaps.
- Mark each number as measured or estimated when the source says which; otherwise say "(source doesn't say)".
- Keep it dense: facts, not summaries of summaries. Skip material irrelevant to the brief.
- If the brief lists no sources, reply with a sources.md that says so, and list open facts the author's thinking relies on.`;
}

export function draftPrompt(doc: DocEntry, ctx: { rulesDir: string; hasTemplate: boolean; authorLine: string }): string {
  return `Write the first draft of a document in draft.md, in your working directory.

Read these first:
- brief.md: what to write, for whom, how long, and the author's own thinking. The author's thinking is the substance; your job is to express it, not replace it.
- sources.md: facts gathered from the sources, with citations. These are the only facts you may use besides the author's thinking.
- ${ctx.rulesDir}/writing-guide.md: the writing rules this doc is judged against. Follow sections 2 and 3 closely.
- ${ctx.rulesDir}/google-style.md: style rules.
${ctx.hasTemplate ? "- template.md: the team's skill for this document type. Use its section structure, order and quality bar. Ignore its interactive process (asking the user section by section): write the whole draft now.\n" : ""}
Requirements:
- Write in English.
- The first line after the title is exactly: ${ctx.authorLine}
- The opening paragraph says what the doc is about, who should read it, and what it asks for. If it recommends something, the recommendation is in the opening paragraph.
- Present a recommendation among the trade-offs when the brief implies a decision.
- Shorter is better. Stay within the target length; under it is fine.
- Use lists and tables where they help a reader skim.
- Never invent facts, numbers, names or dates. When something the doc needs is not in brief.md or sources.md, write [TODO: <what is missing>] in place.
- Link sources inline where a claim depends on them. Only link URLs (Google Docs, Jira, GitHub, web); cite local files by name, never by a local path, since the doc will be published.
- Write in markdown (headings, lists, tables, bold). No HTML.

Only create or edit draft.md. When done, reply with one paragraph: what you wrote and the TODOs left.`;
}

export function selfReviewPrompt(selfReview: string, ctx: { rulesDir: string; dismissed: DocFinding[]; round: number }): string {
  return `You are reviewing a draft document. Read draft.md and brief.md in your working directory, and ${ctx.rulesDir}/google-style.md for the style rules.

Apply this review exactly as written by the author:

<self-review>
${selfReview}
</self-review>

Also check structure: headings in sentence case and in a logical order, every list has a lead-in sentence, sections that belong together are together, and the doc follows the type's expected structure from template.md if that file exists.
${ctx.dismissed.length ? `\nThe author dismissed these findings; do not report them again:\n${ctx.dismissed.map((d) => `- [${d.rule}] "${d.quote}"`).join("\n")}\n` : ""}
This is review round ${ctx.round}. Report only what is wrong with the current draft.md.

Reply with only a JSON object in a \`\`\`json code block:
{
  "findings": [
    {
      "rule": "cuts" | "framing" | "omissions" | "craft" | "ai-tells" | "claims" | "structure",
      "severity": "blocker" | "high" | "medium" | "low",
      "quote": "exact text from draft.md (short, unique enough to find)",
      "issue": "what is wrong, one sentence",
      "suggestion": "shorter replacement or concrete fix, if any"
    }
  ],
  "summary": "one sentence on the draft's state",
  "currentWords": <number>,
  "targetWords": <number>
}

Write "issue", "suggestion" and "summary" in English. Quote exactly; the quote is used to locate the text. Do not pad the list.`;
}

export function fixPrompt(items: Array<{ source: string; rule: string; quote: string; issue: string; suggestion?: string; line?: number }>, round: number): string {
  return `Review round ${round} found these issues in draft.md. Fix every one of them by editing draft.md.

${items
  .map((f, i) => `${i + 1}. [${f.source}${f.rule ? ` · ${f.rule}` : ""}]${f.line ? ` line ${f.line}:` : ""} "${f.quote}": ${f.issue}${f.suggestion ? ` Suggested: ${f.suggestion}` : ""}`)
  .join("\n")}

Rules:
- Fix only these. Don't rewrite other passages or change the doc's meaning, recommendation or structure beyond what an item asks.
- Never add facts, numbers or claims. Keep [TODO: …] markers.
- Edit down, not up: a fix should rarely make the doc longer.
- If an item is wrong (for example a Vale rule misfiring on a product name or a quote), leave the text and say so.
- Keep the authorship line as is.

Reply in English with a short list: one line per item, "fixed" or "skipped: <why>".`;
}
