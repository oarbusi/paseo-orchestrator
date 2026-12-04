Automates the review and PR work around coding agents, plus the team's recurring queues. Agents prepare; anything that posts to Jira or GitHub is a button you press.

PR reviews: reviews PRs where you or your team are requested (people's PRs automatically; bot PRs where you are requested personally wait for your notes), re-reviews new commits, and cleans up when merged. "Draft on GitHub" turns findings into a pending review only you can see.

Review loop (opt-in): an implementer agent in a worktree is reviewed by a fresh read-only reviewer after each turn, opens a draft PR on LGTM, and is woken in batches when CI fails or comments need a response. It replies "Fixed in <sha>: <how>" and only resolves threads started by bots.

My PRs: your open PRs with CI state and unaddressed comments; babysit any of them (plan first, then automatic).

Non-epic: triages the top Ready for Work non-epic tickets in board order; Start assigns the ticket, moves it to In Progress and starts an implementer on a branch named after the key. Shows the PR, whether it is mergeable, and when the ticket is closed.

On-call: while you are on call (Mon–Fri 09:00–18:00 or a cover), triages the HELP queue with the team's triage policy, analyzes failing bot PRs and real nightly failures, skips issues the team already handles, and offers one-click replies, fixes and safe bot-PR merges.

Docs: drafts tech designs, scopes and free-form docs from your thinking and sources, or picks up an existing Google Doc's content as the draft, auto-reviews it against the team writing guide (Vale plus the self-review prompt, up to 3 rounds), runs a perspectives review, and hands you only what needs judgment. Publish to Google Docs on click; changes to a doc that already existed and Process comments are always suggested edits, and your own edits in the doc stay authoritative — Pull from Google Doc brings them in, and later suggestions only push what changed since the last one.

Setup: Paseo 0.17.4+ on macOS with gh and jq (and vale for the Docs page). Create agent profiles named Implementer, Reviewer, Researcher and Planner, plus Writer for the Docs page (or map your own names in the plugin settings). For Jira, store a Personal Access Token in the Keychain under the service name paseo-jira. Turn features on or off under Settings → Plugins → Paseo Orchestrator.
