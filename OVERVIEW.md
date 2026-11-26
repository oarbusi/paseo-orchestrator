Automates the review and PR steps around implementer agents, and the reviews other people request from you.

Review loop: an agent launched with the "Implementer" profile (or labeled `role=implementer`) is reviewed automatically after each turn that changes its diff against the base branch. A fresh agent using the "Reviewer" profile gets the diff inline and answers with findings and `VERDICT: LGTM` or `VERDICT: CHANGES_REQUESTED`. Findings go back to the implementer. After LGTM the implementer commits, pushes, opens a draft PR and subscribes to it. The loop stops after 2 rounds and waits for a human. Reviewers are read-only: plan prompts and anything but read-only git/gh commands are denied.

PR babysitting: the plugin watches each babysat PR every 5 minutes with `gh` (no LLM) and wakes the implementer once per batch, 5 quiet minutes after the latest actionable change (capped at 15 minutes): failing CI once every check has finished (or 30 minutes after the first failure), new unaddressed comments, or green checks on a draft. Implementers fix failing CI, answer unaddressed review comments (`Fixed in <sha>: <how>` or a reason), and mark the PR ready when checks pass. After 3 pushes in a row without green checks the implementer is told to stop and you get a notification. Watched PRs show under "My PRs" with CI state and unaddressed comment count.

Review requests: every 30 minutes the plugin runs `gh search prs --review-requested=@me`, skips drafts and bot/service-account authors, and starts a Reviewer agent for each new PR, in a worktree if the repo is a local Paseo project. When the author pushes and you are still requested, the reviewer re-reviews only the new commits. When the PR is merged or closed, the reviewer and its worktree are archived. Findings stay local until you press "Draft on GitHub", which creates a pending review (visible only to you) with inline comments for you to edit and submit.

PR reviews screen (sidebar): new, open and all reviews with the suggested action, summary, your own GitHub verdict, and how often the reviewer agreed with you. Merged/closed reviews leave the All tab after 5 days ("Show older and hidden" brings them back); "Hide" and "Clear closed" tidy it by hand. Reviews closed more than 14 days ago are deleted from state, with agreement stats kept as running totals. Finished PRs are never re-fetched from GitHub.

Worktrees: untracked symlinks in the main checkout's `.claude/` (such as `skills -> ../.agents/skills`) are recreated in every new worktree so agents get the repo's skills.

Non-epic page (sidebar, ⌘K, `/non-epic`): "Triage non-epic" pulls the top 10 tickets of the board's Ready for Work column through the non-epic quick filter, in board rank order, skipping tickets assigned to someone else. Each new or changed ticket gets a read-only Researcher agent (background, parallel) that classifies it as quick win, medium, needs detail or non-coding, with a summary, approach and open questions. "Start" assigns the ticket to you, moves it to In Progress, and creates a worktree on a branch named after the ticket with an Implementer (or, for "needs detail", a Planner that hands off to an Implementer after you confirm). Jira access uses a Personal Access Token in the macOS Keychain (`paseo-jira`). Components map to repos in `server/config.ts`.

Notifications (macOS): review ready, draft ready, implementer needs you, implementer waiting for permission, CI fix limit, watched PR merged or closed.

Command Center: "Orchestrator: run automated review now" (agent) and "Orchestrator: check review-requested PRs now".

Requires `gh` and `jq` on the daemon host, and agent profiles named "Implementer" and "Reviewer". State and helper scripts live in `~/.paseo/paseo-orchestrator/`.
