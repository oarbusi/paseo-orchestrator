# Paseo Orchestrator

A [Paseo](https://paseo.sh) plugin that automates the review and PR work around coding agents, and the team's recurring queues (PR review requests, non-epic tickets, and the HELP on-call rota), plus a writing loop for design docs.

The guiding rule: **agents prepare, you decide.** Agents triage, review, draft and fix in isolated worktrees. Anything that touches Jira or GitHub on your behalf (posting a reply, approving, merging) is a button you press, with two narrow, documented exceptions (see [Safety rules](#safety-rules)).

## What it does

### The implementer loop

```mermaid
flowchart LR
  A[Implementer agent<br/>in a worktree] -->|turn ends with a diff| B[Reviewer agent<br/>fresh context, read-only]
  B -->|findings| A
  B -->|LGTM| C[Draft PR]
  C --> D[Babysitting]
  D -->|CI failed / new comments<br/>batched| A
  D -->|green draft| E[Marked ready for review]
  B -.->|2 rounds without LGTM| F[Waits for you]
```

- An **Implementer** agent works in its own git worktree on a branch named after the Jira key (e.g. `CLOUDP-12345`).
- After each turn that changes the diff, a **Reviewer** agent with a fresh context reviews it (read-only). Findings go back to the implementer; after 2 rounds without LGTM it stops and waits for you.
- On LGTM the implementer opens a **draft PR**. The plugin then watches the PR every 5 minutes with plain `gh` calls (no LLM) and wakes the implementer **once per batch**, 5 quiet minutes after the latest change: failing CI (only after the whole run finished), new unaddressed comments, or green checks on a draft.
- Replies are posted as you only when low-risk: `Fixed in <sha>: <how>` and replies on bot threads. Any other reply (an explanation, an answer, push-back) becomes a **draft on My PRs** for you to edit and post, with a notification. Agent replies carry a hidden marker so they are never confused with your own comments.
- **Your own comments** on a babysat PR: a comment only you wrote (no one else in the thread, no @mentions) is an instruction for the agent. It does it, then the comment is removed and logged on My PRs ("Your comments handled"). In a discussion with others, the agent replies following the thread.
- **Stronger model when it matters:** comments that need judgment (questions and design points, a second round on the same thread, changes requested, discussions you're in) first go to a read-only consult on your Planner profile; its guidance rides along in the implementer's wake-up. Nits and suggestion blocks stay with the implementer.
- Replying on a **bot-started thread resolves it** automatically (handled). Threads from people, including you, get a reply and are left for the commenter.
- After 3 pushes in a row without green CI, the implementer stops and you get a notification.

The loop is **off by default** (Settings → Review loop). With it off, plugin-started implementers open their own draft PR once tests pass, and babysitting still applies.

### Pages (sidebar)

| Page | What it automates | What waits for you |
|---|---|---|
| **PR reviews** | Every 30 min, finds PRs where you (or your team) are requested and reviews the ones written by people, in a worktree. Re-reviews only the new commits when the author pushes. Archives reviewers and worktrees when the PR merges. Bot PRs where you are requested *personally* wait for your notes. | **Draft on GitHub** turns findings into a *pending* review (visible only to you) to edit and submit. |
| **My PRs** | Lists your open PRs with CI state and unaddressed comments. | **Babysit** a PR opened outside the loop: its first turn is a plan you confirm. |
| **Non-epic** | Pulls all Ready for Work non-epic tickets in board order and triages each one not triaged yet (already triaged tickets are skipped; use **Re-triage** on a ticket to redo it) (quick win / medium / needs detail / non-coding). Shows the PR, whether it is mergeable, and when the Jira ticket is closed. | **Start** (the Implementer works directly) or **Plan first** (the strong Planner profile plans, waits for your OK, then implements in the same session, always reviewed before the draft PR). Both assign the ticket to you and move it to In Progress; triage suggests which one. |
| **Docs** | Drafts written docs (tech design, scope, free-form) from your thinking and sources, then auto-reviews them against the writing rules: up to 3 rounds of Vale plus the self-review prompt, fixing craft issues automatically, then a perspectives review by 4–6 reader personas. See [Docs writing loop](#docs-writing-loop). | Blocker/High findings and unsupported claims (**Fix it** / **Dismiss**), **Ask the writer**, **Publish to Google Docs**, **Process comments**. |
| **On-call** | While you are on call (Mon–Fri 09:00–18:00, or a cover): triages the HELP queue with the team's triage policy, analyzes failing bot PRs and real nightly failures, skips linked issues the team already handles. Each analysis leads with its recommendation. | Post replies (Jira / GitHub), **Start repro** (spawns a repro agent from the triage's repro brief, linked to the card), **Ask for missing info**, **Create CLOUDP tracker** (internal tracking ticket prefilled from the triage), **Start fix**, **Approve & merge** bot PRs the agent recommends merging (re-checked live; the "all safe" bulk merge still requires the `safe`/`easy` bucket with passing CI), security alerts: the analysis ends with a verdict and the matching button (**Start fix** / **Plan first** on a `security/<advisory>` branch, **Open the PR** when one already fixes it, **Dismiss on GitHub** with the evidence when it doesn't apply), manual duties, weekly summary draft. |

### Docs writing loop

```mermaid
flowchart LR
  A[New doc form] --> B[Researcher<br/>gathers sources]
  B --> C[Writer drafts]
  A -->|existing Google Doc| X[Writer picks up<br/>its content as the draft]
  X --> D[Vale + self-review]
  C --> D
  D -->|craft, AI tells, structure| E[Writer fixes]
  E -->|up to 3 rounds| D
  D -->|clean or 3 rounds| F[Perspectives<br/>4–6 readers + synthesis]
  F --> G[Ready for you]
  G -->|Publish / Suggest changes| H[Google Doc]
  H -->|Process comments| I[Suggested edits]
```

- Each doc is a git repo under `~/Documents/writing-docs/<slug>/`: `brief.md`, `sources.md` (facts with citations), `draft.md`, `last-suggested.md` (the draft as last suggested to the Google Doc), `reviews/round-N.json`, `perspectives.md`, `comments.json`. One commit per step, so the detail view can show **What changed** per round.
- The rules live in this repo under [`writing/`](writing/): a condensed Google developer style guide and a [Vale](https://vale.sh) config with Google's rules plus an `AITells` style (puffery, "it's not X, it's Y", stacked hedges, exchange metaphors). The team writing guide is **not in the repo**: put it at `~/.paseo/paseo-orchestrator/writing-guide.md` — its Self-review and Sub-agent review prompt sections are read at runtime.
- **Fixed automatically:** Vale warnings, Medium craft and AI-tell findings, structure. **Left to you:** Blocker/High findings (cuts, framing, omissions) and every claim without a source. The writer never invents facts; gaps become `[TODO: …]`.
- Tech design and scope templates are read live from the skills repo configured in `team.json`. Jira sources are fetched by the plugin with your token.
- **Existing Google Doc:** give one in the New doc form and the writer picks up its current content as `draft.md`, so the loop reviews and improves the doc you already have instead of starting over. An empty doc stays a publish target. **Publish** creates a Google Doc from the markdown (in My Drive, or the folder in settings), or fills an empty existing doc. **Suggest changes** (shown for every linked doc) pushes the local changes back as *suggested edits only* — the writer never uses direct edit mode on a doc that already existed. Once you accept or reject suggestions and edit the doc yourself, your version wins: **Pull from Google Doc** brings it into `draft.md`, Ask the writer pulls it first, and later suggestions only push what changed in `draft.md` since the last suggestion, so they never revert your edits or re-propose what you rejected. **Process comments** reads open comments and makes a *suggested* edit per comment, or explains why not, then pulls the doc text back into `draft.md`. The Google connector can't reply to or resolve comments, so you do that in the doc.
- The Writer may only edit files in the doc's folder and write to the one Google Doc being handled: a doc that already existed accepts suggestions only, and Google Docs listed as sources are read but never written. The permission hook enforces both. The Researcher and Reviewers only read.

## Install

Requirements: Paseo 0.17.4+, macOS (Keychain and notifications), `gh` and `jq` on the daemon host, plugins enabled on your daemon (Settings → Plugins).

```bash
paseo plugin install github:oarbusi/paseo-orchestrator
```

The plugin reads your own git credentials when Paseo clones it. Update later with `paseo plugin update paseo-orchestrator`.

### Setup

1. **Agent profiles** (Settings → host → Agents → Agent profiles). Create four profiles; the names are configurable in the plugin settings:

   | Profile | Suggested setup | Used for |
   |---|---|---|
   | Implementer | capable coding model, **auto** mode | writing code, PRs, babysitting |
   | Reviewer | cheap model, **plan** mode | PR reviews and the loop's reviews |
   | Researcher | cheap model, **plan** mode | triage and analysis |
   | Planner | strongest model, high thinking, **auto** mode | "Plan first" tickets: plans, waits for your OK, then implements |
   | Writer | strongest model, medium thinking, **auto** mode | drafting and revising docs (Docs page) |

2. **GitHub**: `gh auth status` must show you logged in.
3. **Jira** (Non-epic and On-call pages): create a Personal Access Token in Jira (profile → Personal Access Tokens) and store it in the Keychain. The command prompts for the token without echoing it:

   ```bash
   security add-generic-password -s paseo-jira -a "$USER" -w
   ```

4. **Docs page**: `brew install vale` (the Google style ships with the plugin). Google Docs/Drive come from your claude.ai connectors, which the Writer uses for publishing and comments.
5. **Team config**: copy [`team.example.json`](team.example.json) to `~/.paseo/paseo-orchestrator/team.json` and fill in your values: Jira base URL and projects, board and quick-filter IDs, component → repo map, the skills repo holding doc templates, and the on-call team account and triage label. The internal team writing guide goes next to it as `writing-guide.md`.
6. **Plugin settings** (Settings → Plugins → Paseo Orchestrator → cog): turn features on or off, map your profile names, set where your clones live.

## Settings

| Setting | Default | Notes |
|---|---|---|
| PR reviews | on | |
| Start PR reviews automatically | on | Off: requested PRs are listed first and wait for **Start review**; re-reviews wait for a click too. Also a button on the PR reviews page. |
| Review loop | **off** | Opt in when you want implementers reviewed and babysat automatically. |
| Loop for sessions I start with the Implementer profile | **off** | They join once they change something, and never on a PR someone else opened. Off: only plugin-started agents (or ones labeled `role=implementer`) join the loop. |
| Non-epic page | on | Acts only when you press Triage or Start. |
| On-call page | on | Runs only while you mark yourself on call. |
| Docs page | on | Acts only when you start a doc or press a button. |
| macOS notifications | on | |
| Profile names | Implementer / Reviewer / Researcher / Planner / Writer | |
| Writing folder | `~/Documents/writing-docs` | One git repo per doc. |
| Doc review rounds | 3 | Automatic review-and-fix rounds (1–5). |
| Google Drive folder for docs | empty (My Drive) | Folder ID for published docs. |
| Author name for docs | your Jira display name | Used in the authorship line. |
| Clones directory | `~/Documents/repositories` | Scanned for existing clones; repos added to Paseo are cloned here. |
| Scratch directory | plugin data dir | Where agents without a checkout run. |
| Repos without worktrees | empty | Repos too large for worktrees: diff-only reviews, no babysitting. |

Team-wide values (Jira base and projects, board, quick filters, component → repo map, skills repo, on-call team account and label, timings) are read from `~/.paseo/paseo-orchestrator/team.json` — copy [`team.example.json`](team.example.json) there and fill in your values.

## Safety rules

- Agents that review, triage or analyze are **read-only**: plan prompts are refused and only read-only `git` / `gh` commands are allowed (any `gh api` call that sends fields is blocked). The one exception is a **repro agent** you start from a triage: it runs commands locally to reproduce an issue, but its prompts tell it to never touch Jira or GitHub, and its permission prompts reach you like any normal agent's.
- Nothing posts to Jira or GitHub without a click, except:
  - the configured triage label after an on-call triage (same as the team workflow);
  - babysitting replies on **your own** PRs (`Fixed in <sha>: <how>`, replies on bot threads; anything else waits for you as a draft), and resolving threads **started by bots** (a guard script refuses people's threads);
  - removing **your own** instruction comments once handled (a guard script refuses when anyone else replied, when it @mentions people, or when it is a pending review comment).
- **Dismiss on GitHub** re-checks that the alert is still open and is the same advisory/rule before dismissing, and uses the comment you reviewed.
- **Approve & merge** follows the analysis' recommendation (merge/fix/wait) and only works for bot PRs bucketed `safe`/`easy` with passing CI, re-checked live before approving.
- Bot and chore PRs requested from your team are left for the HELP rota; PRs from people are reviewed automatically.
- Branches are always the Jira key, except security fixes from On-call (`security/<advisory-or-rule>`) and repro agents (`repro/<key>`, scratch only).
- Docs: publishing to Google Docs only happens when you press **Publish**; comment feedback becomes *suggestions* you accept or reject.

## Cost

Watching costs no tokens: the PR poller, babysitting watcher and pages use `gh` / Jira API calls only. Tokens are spent when an agent runs: a review or re-review, a triage, an implementer turn, a batched babysitting wake-up.

## Develop

```bash
npm install
npm run typecheck
paseo plugin install "$PWD"        # from a local clone
paseo plugin reload paseo-orchestrator
paseo plugin logs paseo-orchestrator
```

State (reviews, triage results, on-call schedule) lives in `~/.paseo/paseo-orchestrator/state.json`; helper scripts are written to `~/.paseo/paseo-orchestrator/bin/`.
