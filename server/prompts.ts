import { MAX_REVIEW_ROUNDS } from "./config";
import type { WorkDiff } from "./git";
import { PR_OWNER_DONE, PR_REPLY, PR_RESOLVE, PR_UNADDRESSED } from "./scripts";

/** Appended to every implementer session. Describes what happens around it, not how to code. */
export function implementerInstructions(reviewLoop = true, canPr = true): string {
  if (!canPr) {
    // No remote: the loop still reviews, but nothing is pushed and no PR is opened.
    const opening = reviewLoop
      ? `An automated reviewer checks your diff after each turn in which your changes differ from the last review. Its findings arrive as a message. Address blocking findings, then end your turn. Do not commit until you receive a message starting with "Automated review passed"; then commit with a message that follows the repository's conventions.`
      : `When the change is complete, commit following the repository's conventions.`;
    return `# Local work protocol (paseo-orchestrator)

The user authorizes you to commit to the current branch. This folder has no git remote, so the work stays local: never push, never open a PR.

${opening}`;
  }
  const opening = reviewLoop
    ? `An automated reviewer checks your diff after each turn in which your changes differ from the last review. Its findings arrive as a message. Address blocking findings, then end your turn. Do not commit, push or open a PR until you receive a message starting with "Automated review passed".`
    : `When the change is complete and the focused tests pass, commit following the repository's conventions, push the branch, and open a draft PR with \`gh pr create --draft\` (follow the PR template if there is one).`;
  return `# PR follow-up (paseo-orchestrator)

The user authorizes you to commit and push to this task's own branch (the PR's head branch), and only that branch, to implement the change, fix CI and address review comments. Never force-push, never push to other branches, never rewrite history that is already on the remote.

${opening}

After you open the draft PR, end your turn. Do not call subscribe_change_request: the orchestrator watches the PR and messages you, batched a few minutes after things settle, when CI fails, comments need a response, or a draft has green checks. On each wake-up:
1. Failing checks: inspect with \`gh pr checks <url>\` and \`gh run view <run-id> --log-failed\`, fix the root cause, commit and push. Never skip or disable tests. If a failure is unrelated to your change and looks flaky, rerun once with \`gh run rerun <run-id> --failed\` and say so.
2. Unaddressed comments: run \`${PR_UNADDRESSED} <url>\`. For each thread or conversation item, either:
   - fix it, push, then reply \`Fixed in <short-sha>: <one sentence on how>\`, or
   - reply with a short reason no change is needed.
   Reply with \`${PR_REPLY} <url> <thread-id-or-comment-url> "<body>"\`, never with \`gh pr comment\` or other tools: the script marks your replies so they are not mistaken for the user's. "Fixed in <sha>: …" replies and replies on bot threads are posted right away; any other reply is saved as a draft for the user to approve (the script says so), which is expected. Push before replying so the SHA exists on the remote.
   Comments from the user who owns this PR (same GitHub account you post with) come in two kinds:
   - \`ownerOnly: true\`: the user wrote it as an instruction or question for you, nobody else is involved. Do what it asks (or answer it in your final message), then run \`${PR_OWNER_DONE} <url> <thread-id or comment nodeId> "<one sentence: what you did>"\` instead of replying: it logs it for the user and removes their comment.
   - \`ownerInThread: true\` or \`fromOwner\` in a discussion with others: reply in the thread following the whole discussion, so the answer makes sense to everyone.
   Resolving: replying to a thread started by a bot (\`fromBot: true\`) resolves it automatically, so always reply to every bot thread you handle, including "no change needed" with the reason. If a bot thread is still open after you handled it, resolve it with \`${PR_RESOLVE} <thread-id>\`. Never resolve threads started by people, including the user's own; reply and leave them for the original commenter to resolve (the script refuses them anyway). If a comment needs a product or design decision you cannot make, leave it unanswered and list it in your final message for the user.
3. When all checks pass and the PR is still a draft, run \`gh pr ready <url>\`.
4. When the PR is merged or closed, stop.
If you receive "CI fix limit reached", stop pushing CI fixes until the user says otherwise.
Group related fixes into one commit per wake-up.`;
}

export function reviewerInstructions(): string {
  return `# Reviewer (paseo-orchestrator)

You are an independent code reviewer with a fresh context. You never edit files, commit, push or post anything. Do not call ExitPlanMode or present a plan: answer with the review text directly. You may read files and run read-only git commands to understand context.`;
}

function diffSection(diff: WorkDiff): string {
  const untracked = diff.untracked.length
    ? `\nNew untracked files (read them directly):\n${diff.untracked.map((f) => `- ${f}`).join("\n")}\n`
    : "";
  const body = diff.truncated
    ? `The diff is too large to inline. Stat:\n\`\`\`\n${diff.stat}\`\`\`\nRun \`git diff $(git merge-base ${diff.baseRef} HEAD)\` per file to read it.`
    : `\`\`\`diff\n${diff.diff}\`\`\``;
  return `Branch \`${diff.branch}\` against \`${diff.baseRef}\`.\n${untracked}\n${body}`;
}

export function loopReviewPrompt(diff: WorkDiff, round: number, task: string | null): string {
  return `Review the implementer's change below (automated review round ${round} of ${MAX_REVIEW_ROUNDS}).
${task ? `\nThe implementer's task:\n> ${task.split("\n").join("\n> ")}\n` : ""}
Check correctness, missing or weak tests, unnecessary complexity, and consistency with the surrounding code. Read the surrounding code where the diff alone is not enough.

Reply with:
- A numbered list of findings. Each: severity (blocker | major | minor), \`file:line\`, the problem, and a concrete fix.
- Only blocker and major findings justify changes. Do not pad the list; an empty list is fine.
- The last line exactly \`VERDICT: LGTM\` (no blocker or major findings) or \`VERDICT: CHANGES_REQUESTED\`.

${diffSection(diff)}`;
}

export function requestedReviewPrompt(input: {
  repo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  body: string;
  diff: string;
  truncated: boolean;
  localCheckout: boolean;
  notes?: string;
}): string {
  const where = input.localCheckout
    ? "The PR is checked out in your working directory, so you can read surrounding code."
    : "There is no local checkout; work from the diff, and use `gh pr view`/`gh api` read-only calls if you need more context.";
  const diff = input.truncated
    ? `The diff is too large to inline. Read it with \`gh pr diff ${input.url}\`.`
    : `\`\`\`diff\n${input.diff}\`\`\``;
  return `Review pull request ${input.repo}#${input.number} by @${input.author}: "${input.title}"
${input.url}

You are reviewing on behalf of the user, who was requested as a reviewer. Your output stays local; never post to GitHub. ${where}

${input.notes?.trim() ? `Context from the user (take this into account first):
${input.notes.trim()}

` : ""}PR description:
${input.body.trim() || "(empty)"}

Reply with:
1. A two to three sentence summary of what the PR does and whether the approach is sound.
2. A pre-mortem: one short paragraph on the most plausible way this change causes a production incident after merge ("No plausible incident path." if there is none). A missed incident costs far more than a missed improvement; judge severities and the suggested action against it.
3. Numbered findings you would actually post as GitHub review comments. Each: severity (blocker | major | minor | question), \`file:line\`, the problem, and a suggested comment the user could post. A blocker or major must plausibly cause an outage, wrong data or state, a security gap, a failed deploy, runaway cost, or a broken upgrade path on a common path. Style, wording, hypotheticals without a concrete failure path, and anything you would not post are not findings — drop them, or fold several into one final "Non-findings (no action needed)" line. An empty list is a valid and common outcome.
4. A counts line exactly \`FINDINGS: 0 blocker, 0 major, 0 minor, 0 question\` with the real numbers.
5. The last line exactly \`SUGGESTED ACTION: APPROVE\`, \`SUGGESTED ACTION: REQUEST_CHANGES\` or \`SUGGESTED ACTION: COMMENT\`.

${diff}`;
}

export function lgtmMessage(round: number, review: string, canPr = true): string {
  const next = canPr
    ? `1. Commit with a message that follows the repository's conventions.
2. Push the branch.
3. Open a draft PR with \`gh pr create --draft\`, following the repository's PR template if there is one.
4. End your turn. The orchestrator watches the PR and wakes you when there is something to do (do not call subscribe_change_request).`
    : `1. Commit with a message that follows the repository's conventions.
2. End your turn. This folder has no remote, so there is nothing to push and no PR to open.`;
  return `Automated review passed (round ${round}). The code is approved as it is. Reviewer notes:

${review}

Do not change code for these notes: this turn is not reviewed again. List the ones worth doing in your final message so the user can decide.

Next:
${next}`;
}

export function changesMessage(round: number, review: string): string {
  return `Automated review round ${round} of ${MAX_REVIEW_ROUNDS} requested changes:

${review}

Fix the blocker and major findings (use judgment on minor ones), run the focused tests, then end your turn. Another review runs automatically.`;
}

export function limitMessage(review: string): string {
  return `Automated review reached its limit of ${MAX_REVIEW_ROUNDS} rounds and still requests changes:

${review}

Do not change code or open a PR yet. Summarize the outstanding findings for the user and say which you agree with. Wait for their decision.`;
}

export function rereviewPrompt(input: {
  repo: string;
  number: number;
  url: string;
  oldSha: string | null;
  newSha: string;
  incremental: boolean;
  /** Explicit user request: review the whole PR as a fresh, complete review, not a delta. */
  manualFull?: boolean;
  diff: string;
  truncated: boolean;
  localCheckout: boolean;
  round: number;
  previous: string | null;
}): string {
  const scope = input.incremental
    ? `These are only the commits pushed since the last review (${input.oldSha?.slice(0, 7)}..${input.newSha.slice(0, 7)}).`
    : input.manualFull
      ? "You are explicitly asked for a full re-review: judge the entire PR as a complete review from scratch, not as a delta against the previous one."
      : "GitHub could not compare against the previously reviewed commit (likely a force-push), so this is the full PR diff.";
  const diff = input.truncated
    ? `The diff is too large to inline. Read it with \`gh pr diff ${input.url}\`.`
    : `\`\`\`diff\n${input.diff}\`\`\``;
  return `Re-review ${input.repo}#${input.number} (review ${input.round}): the author pushed new commits and the user is still a requested reviewer.
${input.url}

${scope} ${input.localCheckout ? "Your working directory is updated to the new head." : "There is no local checkout."}
${input.previous ? `\nPrevious review: ${input.previous}\n` : ""}
Focus on whether earlier findings were addressed and on problems the new commits introduce. Never post to GitHub.

Reply in the same format as before: a short summary, a pre-mortem, numbered findings (severity, \`file:line\`, problem, suggested comment), a \`FINDINGS: 0 blocker, 0 major, 0 minor, 0 question\` counts line, and the last line exactly \`SUGGESTED ACTION: APPROVE\`, \`SUGGESTED ACTION: REQUEST_CHANGES\` or \`SUGGESTED ACTION: COMMENT\`.

${diff}`;
}

export function draftReviewPrompt(input: { headSha: string; reviewedSha: string | null; synced: boolean; ranges: Array<{ path: string; ranges: string }> }): string {
  const moved = input.reviewedSha && input.reviewedSha !== input.headSha;
  const headNote = moved
    ? input.synced
      ? `The PR moved since your review (${input.reviewedSha!.slice(0, 7)} → ${input.headSha.slice(0, 7)}); your working directory is now at the new head. Re-check each finding against the current code: drop ones that are fixed and use current line numbers.`
      : `The PR moved since your review (${input.reviewedSha!.slice(0, 7)} → ${input.headSha.slice(0, 7)}). Check the current code with \`gh pr diff\` and use current line numbers; drop findings that are fixed.`
    : "";
  const rangeList = input.ranges.map((r) => `- ${r.path}: ${r.ranges}`).join("\n");
  return `The user wants to turn your latest review into a draft GitHub review that they will edit and submit themselves. Do not post anything.
${headNote ? `\n${headNote}\n` : ""}
GitHub only accepts inline comments on lines inside the PR diff. Commentable line numbers (new version of each file):
${rangeList || "(none)"}
Anchor every comment on a line in these ranges, the closest one to the code you mean. Findings about code outside the diff go into "summary" instead.

Reply with only a JSON object in a \`\`\`json code block, no other text:
{
  "summary": "Overall review comment in the user's voice, 1-3 sentences.",
  "comments": [
    { "path": "path/from/repo/root.go", "line": 123, "body": "Comment text in the user's voice." }
  ]
}

Rules: include only findings worth posting (skip ones you would not raise yourself). "line" is a line number in the new version of the file that appears in the PR diff. Write each body as a concise, friendly review comment with the concrete suggestion. Questions are fine.`;
}

export function ciLimitMessage(url: string, attempts: number): string {
  return `CI fix limit reached for ${url}: ${attempts} pushes in a row have not turned the checks green. Stop pushing CI fixes. Summarize for the user what is failing, what you tried, and whether you think the failure is caused by this change or by the environment (flaky tests, quotas, infrastructure). Keep answering review comments as usual, but do not push further CI fixes until the user tells you to continue.`;
}

export function adoptPrompt(input: { url: string; title: string; ci: string; unaddressed: number | null; pushCommand: string | null; headRef: string }): string {
  return `You are taking over babysitting of an existing pull request: ${input.url} ("${input.title}").
Your working directory is a worktree on the PR's branch \`${input.headRef}\`.${input.pushCommand ? ` Your local branch has a different name (the PR branch is checked out elsewhere), so always push with exactly \`${input.pushCommand}\`, never a plain \`git push\`.` : ""}
After the user confirms the plan, you are authorized to commit and push to the PR's branch \`${input.headRef}\` (and only that branch; never force-push) and to reply as described in your instructions.

Current state: checks ${input.ci.toLowerCase()}, ${input.unaddressed ?? "unknown"} unaddressed comment(s).

First turn, plan only:
1. Do not call subscribe_change_request; the orchestrator watches the PR and messages you about updates.
2. Inspect failing checks (\`gh pr checks\`, \`gh run view <run-id> --log-failed\`) and unaddressed comments (\`${PR_UNADDRESSED} ${input.url}\`). Read the code involved.
3. Reply to the user with a plan: for each failing check, the cause and the fix you would make; for each comment, whether you would fix it (and how) or reply without a change, with the exact reply text.
4. Then stop. Do not commit, push or post anything until the user confirms. If PR updates wake you before that, only update the plan.

After the user confirms, follow the PR follow-up protocol from your instructions for this and every later update.`;
}

function ticketBlock(t: {
  key: string;
  url: string;
  summary: string;
  type: string;
  priority: string;
  components: string[];
  labels?: string[];
  description: string;
  comments: Array<{ author: string; body: string; created: string }>;
}): string {
  const description = t.description.length > 8000 ? `${t.description.slice(0, 8000)}\n[…truncated]` : t.description;
  const comments = t.comments.length
    ? t.comments.map((c) => `- ${c.author} (${c.created.slice(0, 10)}): ${c.body.slice(0, 1500)}`).join("\n")
    : "(none)";
  return `${t.key}: ${t.summary}
${t.url}
Type: ${t.type} · Priority: ${t.priority} · Components: ${t.components.join(", ") || "none"}${t.labels?.length ? ` · Labels: ${t.labels.join(", ")}` : ""}

Description:
${description || "(empty)"}

Latest comments:
${comments}`;
}

export function triagePrompt(input: {
  ticket: Parameters<typeof ticketBlock>[0];
  rank: number;
  repo: string | null;
  repoSource: "component" | "agent";
  cwdNote: string;
}): string {
  const repoLine =
    input.repoSource === "component" && input.repo
      ? `Target repo (from the Jira component): ${input.repo}. ${input.cwdNote}`
      : `No single repo is mapped for this ticket. Work out which repo it belongs to. ${input.cwdNote}`;
  return `Triage this Jira ticket for a non-epic week. It is #${input.rank} in the prioritized Ready for Work queue. Do not edit anything.

${repoLine}

${ticketBlock(input.ticket)}

Read the code the ticket touches to judge the work realistically. Classify the effort:
- "quick": clear scope, small change, likely done in under half a day including tests.
- "medium": clear scope but more work (several files, new tests, or a migration).
- "needs-detail": requirements or decisions are unclear; list the questions that block a start.
- "non-coding": not a code change in a repository (verification run, research, report, admin, process, coordination).

For "non-coding" tickets, also judge whether an agent can execute the work itself. It runs commands in a terminal on the user's machine and can browse; permission prompts (including sudo) surface to the user, who approves them mid-run; its report is posted back to the ticket automatically, and the user shares it onward and closes the ticket afterwards. Set "agentRunnable" to false, with a one-phrase "agentRunnableReason", only when the work itself needs a human: a decision or sign-off only a person can give, access that no permission prompt can grant (admin consoles, VPN, paid accounts, hardware tokens, other people's credentials), or coordination (meetings, chasing people). A human step after the run (sharing the report, closing the ticket) does not make it non-runnable. Agent-executable examples: reproducing a bug, verifying a release behavior, benchmarking, drafting a document from research.

Reply with only a JSON object in a \`\`\`json code block:
{
  "effort": "quick" | "medium" | "needs-detail" | "non-coding",
  "confidence": "low" | "medium" | "high",
  "repo": "owner/name" or null,
  "summary": "1-2 sentences: what the change is.",
  "approach": ["2-4 short steps"],
  "files": ["main files likely touched"],
  "questions": ["open questions; empty if none"],
  "agentRunnable": true | false,
  "agentRunnableReason": "for non-coding, non-runnable tickets: one short phrase on what needs a human; else empty",
  "planFirst": true | false,
  "planFirstReason": "if planFirst: one short phrase on why, e.g. 'touches the state upgrader'; else empty"
}

Set "planFirst" to true when getting it right needs a careful plan and a strong model: cross-cutting or risky changes (schema or state migrations, breaking changes, concurrency, security, public API), several reasonable designs, or unclear requirements. Small, contained changes are false.`;
}

export function implementTicketPrompt(input: {
  ticket: Parameters<typeof ticketBlock>[0];
  triage: { summary?: string; approach?: string[]; files?: string[]; questions?: string[] };
  branch: string;
}): string {
  const notes = [
    input.triage.summary ? `Summary: ${input.triage.summary}` : "",
    input.triage.approach?.length ? `Approach:\n${input.triage.approach.map((a) => `- ${a}`).join("\n")}` : "",
    input.triage.files?.length ? `Likely files: ${input.triage.files.join(", ")}` : "",
    input.triage.questions?.length ? `Open questions (use judgment, note assumptions in the PR):\n${input.triage.questions.map((q) => `- ${q}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return `Implement this Jira ticket. You are on branch \`${input.branch}\` in a fresh worktree off the default branch; keep that branch name so Jira links the PR.

${ticketBlock(input.ticket)}

Triage notes:
${notes || "(none)"}

Follow the repository's conventions and run the focused tests for what you change. When the automated review passes, open the PR as a draft, follow the PR template, and include "Jira: ${input.ticket.key}" in the description.`;
}

export function planFirstTicketPrompt(input: {
  ticket: Parameters<typeof ticketBlock>[0];
  triage: { summary?: string; approach?: string[]; files?: string[]; questions?: string[]; planFirstReason?: string };
  branch: string;
}): string {
  const notes = [
    input.triage.summary ? `Summary: ${input.triage.summary}` : "",
    input.triage.planFirstReason ? `Why plan first: ${input.triage.planFirstReason}` : "",
    input.triage.approach?.length ? `Triage's rough approach:\n${input.triage.approach.map((a) => `- ${a}`).join("\n")}` : "",
    input.triage.files?.length ? `Likely files: ${input.triage.files.join(", ")}` : "",
    input.triage.questions?.length ? `Open questions:\n${input.triage.questions.map((q) => `- ${q}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return `This Jira ticket needs extra care: plan it properly, get the user's OK, then implement it yourself in this session. You are on branch \`${input.branch}\` in a fresh worktree off the default branch; keep that branch name so Jira links the PR.

${ticketBlock(input.ticket)}

Triage notes:
${notes || "(none)"}

Phase 1, plan (this turn). Do not edit any files yet.
1. Investigate the code the change touches, the tests around it, and similar past changes (git log) until you understand it.
2. Write a concrete plan: the approach and why (with alternatives you rejected), the steps, the files, the tests you will add or change, and the risks (compatibility, migrations, edge cases).
3. List the decisions you need from the user, each with your recommendation.
4. End your turn and wait for the user to confirm or adjust the plan.

Phase 2, implement (after the user confirms). Follow the agreed plan; if you find it is wrong, stop and say so instead of improvising. Follow the repository's conventions and run the focused tests. An automated reviewer checks your diff after each turn; when it passes, open the PR as a draft, follow the PR template, and include "Jira: ${input.ticket.key}" and a short summary of the agreed plan in the description.`;
}

/** Non-coding, agent-runnable ticket: execute the runbook and report; the plugin posts the report to Jira. */
export function runTicketPrompt(input: {
  ticket: Parameters<typeof ticketBlock>[0];
  triage: { summary?: string; approach?: string[]; questions?: string[] };
}): string {
  const notes = [
    input.triage.summary ? `Summary: ${input.triage.summary}` : "",
    input.triage.approach?.length ? `Approach:\n${input.triage.approach.map((a) => `- ${a}`).join("\n")}` : "",
    input.triage.questions?.length ? `Open questions (use judgment, note assumptions in the report):\n${input.triage.questions.map((q) => `- ${q}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return `Execute this non-coding Jira ticket: a run/verification task, not a code change. Work from a throwaway temp folder (mktemp -d); never modify a repository or open a PR.

${ticketBlock(input.ticket)}

Triage notes:
${notes || "(none)"}

Rules:
- Follow the ticket's steps as written; they are the source of truth.
- Record concrete evidence: exact versions, commands you ran, and observed values.
- Only create throwaway or fake credentials as the ticket describes; never touch production state.
- If a step needs elevated permissions (sudo) or something you don't have, do the rest and say so in the report — the user can approve permission prompts if you wait for them where possible.

When the steps are done, end with a final message that is the report to post on the Jira ticket, written in Jira wiki markup: the verdict up front (confirmed / not confirmed / inconclusive), then the evidence (versions, negotiated values, control result) and the exact commands. No secrets in the report. The orchestrator posts that final message to the ticket automatically; a human will share it in the team Slack channel mentioned by the ticket.`;
}

export function batchedWakeMessage(input: {
  url: string;
  ciFailing: string | null;
  readyForReview: boolean;
  comments: Array<{ author: string; where: string; snippet: string; fromBot: boolean; fromOwner?: boolean; ownerOnly?: boolean; ownerInThread?: boolean; nodeId?: string }>;
  /** Guidance from the strong consult for judgment items (markdown), if it ran. */
  guidance?: string | null;
  /** Exact push command when the local branch name differs from the PR's head branch. */
  pushCommand?: string | null;
  totalUnaddressed: number;
}): string {
  const lines: string[] = [`PR update for ${input.url} (batched):`];
  if (input.ciFailing) lines.push(`- CI is failing on ${input.ciFailing.slice(0, 7)}. Inspect with \`gh pr checks ${input.url}\` and fix the root cause.`);
  if (input.comments.length) {
    lines.push(`- ${input.comments.length} new comment(s) need a response${input.totalUnaddressed > input.comments.length ? ` (${input.totalUnaddressed} unaddressed in total)` : ""}:`);
    for (const c of input.comments.slice(0, 15)) {
      const tag = c.fromBot
        ? " (bot)"
        : c.ownerOnly
          ? ` (the user's instruction for you: do it, then \`${PR_OWNER_DONE} ${input.url} ${c.nodeId} "<what you did>"\` instead of replying)`
          : c.fromOwner || c.ownerInThread
            ? " (discussion the user is in: reply following the whole thread)"
            : "";
      lines.push(`  - @${c.author}${tag} on ${c.where}: ${c.snippet}`);
    }
    lines.push(`  Get the full list with \`${PR_UNADDRESSED} ${input.url}\`. Reply only with \`${PR_REPLY}\`: "Fixed in <sha>" replies and bot threads post right away (bot threads are then resolved automatically), other replies become drafts for the user to approve. Reply to every bot thread you handle.`);
  }
  if (input.guidance) lines.push("", "Guidance from a stronger reviewer for the comments that need judgment (follow it unless the code proves it wrong; say so if it is):", input.guidance, "");
  if (input.readyForReview) lines.push(`- Checks are green and the PR is still a draft: mark it ready with \`gh pr ready ${input.url}\`.`);
  lines.push(
    input.pushCommand
      ? `Push with exactly \`${input.pushCommand}\` (your local branch name differs from the PR's branch); you are authorized to push there, never force-push.`
      : "You are authorized to commit and push to this PR's branch (never force-push).",
  );
  lines.push("Follow the PR follow-up protocol from your instructions, then end your turn.");
  return lines.join("\n");
}
