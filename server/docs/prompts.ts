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
    doc.existingDoc ? `- **Existing Google Doc:** ${doc.existingDoc} (its current content is the starting draft; later changes are suggested)` : "",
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

export function draftPrompt(doc: DocEntry, ctx: { rulesDir: string; guidePath: string; hasTemplate: boolean; authorLine: string }): string {
  return `Write the first draft of a document in draft.md, in your working directory.

Read these first:
- brief.md: what to write, for whom, how long, and the author's own thinking. The author's thinking is the substance; your job is to express it, not replace it.
- sources.md: facts gathered from the sources, with citations. These are the only facts you may use besides the author's thinking.
- ${ctx.guidePath}: the writing rules this doc is judged against. Follow sections 2 and 3 closely.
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

export function personasPrompt(subAgentReview: string): string {
  return `Read brief.md and draft.md in your working directory. You are setting up a perspectives review of the draft, as described by the author:

<sub-agent-review>
${subAgentReview}
</sub-agent-review>

Choose four to six perspectives that match this document's real audience (from brief.md). Start from the list above and replace any that do not apply. Do not review the draft yourself.

Reply in English with only a JSON object in a \`\`\`json code block:
{ "personas": [ { "name": "short label, e.g. Director", "who": "one sentence: who this reader is and what they care about" } ] }`;
}

export function perspectivePrompt(persona: { name: string; who: string }): string {
  return `Read draft.md in your working directory as this person, and only as this person:

**${persona.name}**: ${persona.who}

You have not seen any other review. Do not rewrite the document. Reply in English, in markdown, with exactly these sections:

## What I would do after reading it
## What I still don't know
## The claim I would challenge
## The passage that lost me
(quote it exactly)
## The ask, as I understood it
(one sentence; say "unclear" if you can't tell)
## Sections I used
(list the headings you actually needed)`;
}

export function synthesisPrompt(reviews: Array<{ name: string; who: string; text: string }>, headings: string[]): string {
  return `Several reviewers read draft.md independently, each as a different reader. Their reviews are below. Synthesize them for the author, in this order:

1. Anything two or more reviewers raised independently. This is the highest signal. Report it first and say who raised it.
2. Anywhere the reviewers understood the document differently from each other. That is where the writing is ambiguous, not where they are wrong.
3. Any reviewer who could not tell what the document asks them to do.
4. What to cut, based on which sections no reviewer used. The draft's sections are: ${headings.join("; ") || "(no headings)"}.

Do not rewrite the document and do not resolve the disagreements. Quote the draft where it helps. Reply in English, in markdown, with one "##" heading per numbered part (write "Nothing." under a part with no findings). No preamble.

${reviews.map((r) => `<review reader="${r.name}" who="${r.who.replace(/"/g, "'")}">\n${r.text}\n</review>`).join("\n\n")}`;
}

export function revisePrompt(input: { instruction: string; finding?: { rule: string; severity: string; quote: string; issue: string; suggestion?: string } }): string {
  if (input.finding) {
    const f = input.finding;
    return `The author wants you to address this review finding in draft.md:

[${f.severity} · ${f.rule}] "${f.quote}": ${f.issue}${f.suggestion ? ` (Reviewer's suggestion: ${f.suggestion})` : ""}

The author's instruction: ${input.instruction.trim() || "Fix it as you see fit, within the rules below."}

Rules: change only what this needs; never invent facts, numbers or names (if the fix needs a fact you don't have, keep or add a [TODO: …] and say so); edit down rather than up; keep the authorship line.
Reply in English in one or two sentences: what you changed.`;
  }
  return `The author says, about draft.md:

${input.instruction.trim()}

If this asks for a change, make it in draft.md. If it is a question, answer it without editing. Never invent facts, numbers or names; keep the authorship line.
Reply in English, briefly: your answer, or what you changed.`;
}

/** Seed draft.md from an existing Google Doc that already has content, without rewriting it. */
export function importPrompt(input: { docId: string }): string {
  return `Pick up an existing Google Doc as the starting draft for this document: ${input.docId}.

1. Find the Google Docs tools with ToolSearch ("google docs read").
2. Read the doc with read_doc, commentsIncluded: true.
3. Write the doc's current content to draft.md in your working directory, as markdown, faithfully:
   - Keep every heading, paragraph, list, table and link, in the same order and with the same wording.
   - Do not rewrite, shorten, improve, reorder, summarize or add anything. Later review steps do the editing.
   - Do not copy comment text into the draft.
   - If the doc's first body line is an authorship line, keep it; otherwise don't add one.
4. If the doc is empty (no body text beyond a title line), don't create draft.md.

Only read the doc. Don't edit, share, move, copy or delete anything.
Reply in English in one sentence: whether you wrote draft.md and how many words it has.`;
}

/** Rewrite draft.md from the doc as the author currently has it, so their own edits become the base. */
export function pullPrompt(input: { docId: string }): string {
  return `Pull the author's current version of the Google Doc ${input.docId} into draft.md in your working directory.

1. Find the Google Docs tools with ToolSearch ("google docs read").
2. Read the doc with read_doc. It returns the accepted text (not pending suggestions).
3. Rewrite draft.md as markdown from that text, faithfully: keep every heading, paragraph, list, table and link, in the same order and wording. The author may have edited the doc by hand; those edits are authoritative. Do not improve, shorten, reorder or add anything.
4. Don't copy comment text into the draft.

Only read the doc. Don't edit, share, move, copy or delete anything.
Reply in English in one sentence: how many words draft.md has now.`;
}

export function publishPrompt(input: { title: string; folderId: string; existingDocId: string | null }): string {
  if (input.existingDocId) {
    return `Suggest the changes in draft.md (in your working directory) to an existing Google Doc: ${input.existingDocId}.

The author accepts or rejects your suggestions and may edit the doc by hand. Their current doc is authoritative.

1. Find the Google Docs tools with ToolSearch ("google docs read update").
2. Read the doc with read_doc, and read draft.md. If last-suggested.md exists, read it: it is what draft.md was when you last suggested changes to this doc. If it doesn't exist, treat the doc's current text as the previous state.
3. Work out what still needs to change: compare last-suggested.md (or the doc) with draft.md. The doc may already contain some of those changes (the author accepted them), and the author may have rejected others or edited the text themselves.
4. For each change that is still missing from the doc, apply it as a suggested edit:
   - Use update_doc with writeControl {"writeMode": "SUGGEST"} (never "EDIT").
   - Insert additions as suggested insertions, remove deletions as suggested deletions, and propose rewrites as a deletion plus an insertion.
   - Adapt the change to the doc's current wording. Never revert, delete or overwrite text the author wrote or kept; if a change no longer makes sense against their edit, skip it.
   - Don't re-propose a change the author already rejected: only propose what changed in draft.md since last-suggested.md.
   - Leave every passage that already matches untouched.
5. Never replace or clear the whole body, and never use EDIT mode or any direct write.
6. If nothing is missing, make no suggestions.
7. Finally, rewrite draft.md as markdown for the intended result: the doc's current accepted text with the changes you suggested applied, including the author's own edits. Keep headings, lists, tables and links. This keeps the local draft in step with the doc.
8. Only use read_doc and update_doc. Don't share, move, copy or delete anything.

Reply with only a JSON object in a \`\`\`json code block: {"docId": "...", "url": "https://docs.google.com/document/d/<id>/edit", "suggested": <number of suggested edits>} or {"error": "..."}`;
  }
  return `Publish draft.md (in your working directory) as a new Google Doc.

1. Find the Google Drive create_file tool with ToolSearch ("google drive create file").
2. Call it once with: title "${input.title.replace(/"/g, "'")}", textContent = the full content of draft.md exactly as it is, contentMimeType "text/markdown"${input.folderId ? `, parentId "${input.folderId}"` : ""}. Leave disableConversionToGoogleType unset, so Drive converts the markdown into a formatted Google Doc.
3. Google's markdown import leaves literal "**" in table cells. Find the Google Docs update_doc tool with ToolSearch and call it once on the new doc with writeControl {"writeMode": "EDIT"} and one replaceAllText request: containsText {"text": "**", "matchCase": true}, replaceText "". This is the only direct edit: it runs on the empty doc this step just created, before anyone else sees it. Never use EDIT on a doc that already existed.
4. Don't share, move, copy or delete anything, and don't create more than one file.

Reply with only a JSON object in a \`\`\`json code block: {"docId": "<file id>", "url": "https://docs.google.com/document/d/<file id>/edit"} or {"error": "..."}`;
}

export function commentsPrompt(input: { docId: string; processed: string[] }): string {
  return `Process the reviewers' comments on the Google Doc ${input.docId}. This doc was published from draft.md in your working directory.

1. Find the Google Docs tools with ToolSearch ("google docs read update").
2. Read the doc with read_doc and commentsIncluded: true.
3. Consider each open (unresolved) comment${input.processed.length ? `, skipping these comment ids, already processed: ${input.processed.join(", ")}` : ""}. Replies in a thread are part of that comment.
4. For each comment, decide:
   - If it asks for a change you can make without inventing facts: make it as a suggested edit with update_doc and writeControl {"writeMode": "SUGGEST"} (for example replaceAllText on the exact passage, or deleteContentRange plus insertText at the right indices). Never use EDIT mode here: the author accepts or rejects suggestions.
   - If it needs facts or a decision only the author has, or you disagree, don't change the doc; explain why.
   The writing rules still apply: shorter is better, no invented facts, keep the author's voice.
5. You cannot reply to or resolve comments; the author does that.
6. Finally, rewrite draft.md as markdown from the doc's current text (the accepted text, not your pending suggestions), so the local draft matches the doc. Keep headings, lists, tables and links.

Reply in English with only a JSON object in a \`\`\`json code block:
{
  "resolutions": [
    { "commentId": "...", "author": "...", "comment": "the comment text (short)", "quote": "the passage it is anchored to (short)", "action": "suggested" | "not-changed", "explanation": "one or two sentences for the author" }
  ],
  "pulled": true | false
}`;
}
