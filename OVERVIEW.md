Automates the review and PR steps around implementer agents.

Review loop: an agent launched with the "Implementer" profile (or labeled `role=implementer`) is reviewed automatically after each turn that changes its diff against the base branch. A fresh agent using the "Reviewer" profile gets the diff inline and answers with findings and `VERDICT: LGTM` or `VERDICT: CHANGES_REQUESTED`. Findings go back to the implementer. After LGTM the implementer commits, pushes, opens a draft PR and subscribes to it. The loop stops after 2 rounds and waits for a human. Reviewers are read-only: plan prompts and anything but read-only git/gh commands are denied.

PR babysitting: implementers get instructions to fix failing CI, answer unaddressed review comments (`Fixed in <sha>: <how>` or a reason), and mark the PR ready when checks pass. Helper scripts are written to `~/.paseo/paseo-orchestrator/bin`.

Review requests: every 30 minutes the plugin runs `gh search prs --review-requested=@me`, skips drafts and bot/service-account authors, and starts a Reviewer agent for each new PR, in a worktree if the repo is a local Paseo project. Findings stay local. Handled PRs are recorded in `~/.paseo/paseo-orchestrator/state.json`.

Command Center: "Orchestrator: run automated review now" (agent) resets the round count and reviews the current diff. "Orchestrator: check review-requested PRs now" runs the poller.

Requires `gh` and `jq` on the daemon host, and agent profiles named "Implementer" and "Reviewer".
