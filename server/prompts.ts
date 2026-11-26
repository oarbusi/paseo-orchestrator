import { MAX_REVIEW_ROUNDS } from "./config";
import type { WorkDiff } from "./git";
import { PR_REPLY, PR_UNADDRESSED } from "./scripts";

/** Appended to every implementer session. Describes what happens around it, not how to code. */
export function implementerInstructions(): string {
  return `# Automated review and PR follow-up (paseo-orchestrator)

An automated reviewer checks your diff after each turn in which your changes differ from the last review. Its findings arrive as a message. Address blocking findings, then end your turn. Do not commit, push or open a PR until you receive a message starting with "Automated review passed".

After you open the draft PR and call subscribe_change_request with its URL, PR updates wake you. On each wake-up:
1. Failing checks: inspect with \`gh pr checks <url>\` and \`gh run view <run-id> --log-failed\`, fix the root cause, commit and push. Never skip or disable tests. If a failure is unrelated to your change and looks flaky, rerun once with \`gh run rerun <run-id> --failed\` and say so.
2. Unaddressed comments: run \`${PR_UNADDRESSED} <url>\`. For each thread or conversation item, either:
   - fix it, push, then reply \`Fixed in <short-sha>: <one sentence on how>\`, or
   - reply with a short reason no change is needed.
   Reply with \`${PR_REPLY} <url> <thread-id-or-comment-url> "<body>"\`. Push before replying so the SHA exists on the remote. Do not resolve threads; reviewers do that. If a comment needs a product or design decision you cannot make, leave it unanswered and list it in your final message for the user.
3. When all checks pass and the PR is still a draft, run \`gh pr ready <url>\`.
4. When the PR is merged or closed, stop.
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

PR description:
${input.body.trim() || "(empty)"}

Reply with:
1. A two to three sentence summary of what the PR does and whether the approach is sound.
2. Numbered findings, each with severity (blocker | major | minor | question), \`file:line\`, the problem, and a suggested comment the user could post.
3. The last line exactly \`SUGGESTED ACTION: APPROVE\`, \`SUGGESTED ACTION: REQUEST_CHANGES\` or \`SUGGESTED ACTION: COMMENT\`.

${diff}`;
}

export function lgtmMessage(round: number, review: string): string {
  return `Automated review passed (round ${round}). Reviewer notes, minor items are optional:

${review}

Next:
1. Commit with a message that follows the repository's conventions.
2. Push the branch.
3. Open a draft PR with \`gh pr create --draft\`, following the repository's PR template if there is one.
4. Call subscribe_change_request with the PR URL, then end your turn.`;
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
