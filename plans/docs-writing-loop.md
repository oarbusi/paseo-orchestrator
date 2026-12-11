# Plan: Docs writing loop (Docs page)

Status: agreed 2026-12-01. All 3 phases built 2026-12-01. 2026-12-03: the existing Google Doc field now picks up a doc that already has content as the starting draft, and every edit to a doc that already existed is a suggested edit. Not built: automatic detection of new Google Doc comments (needs an agent per check, so it stays a button). Build in 3 phases; each phase is usable on its own.

## Goal

Draft written docs (tech designs, scopes, free-form) with agents, auto-review them against the user's writing rules until they are in good shape, then hand off for human review in Google Docs. The user gets involved at "Ready for you", not at the first draft.

## Agreed decisions

- **Doc types:** written docs only (no slides). Templates are Tech design and Scope, read live from the skills repo configured in `team.json` (via `gh api`, cached for 1h like the on-call policy). Free-form uses the structure given in the brief.
- **Per-doc folder:** `~/Documents/writing-docs/<slug>/`, a git repo with one commit per round. Files:
  - `brief.md`
  - `sources.md`: facts, each with a source link
  - `draft.md`
  - `last-suggested.md`: the draft as it was when its changes were last suggested to the Google Doc
  - `reviews/round-N.json`
  - `perspectives.md`
  - `comments.json`
- **Rules:** the style guide and Vale config live in the plugin repo under `writing/rules/`, so they survive a laptop change; the internal team writing guide is kept outside the repo (state dir).
  - `writing-guide.md`: the user's "Writing Guide: AI-Assisted and Otherwise": its principles, the **Self-review prompt** (rules 1–6, Blocker/High/Medium/Low) and the **Sub-Agent Review prompt** (4–6 perspectives plus synthesis).
  - `google-style.md`: a distillation of Flutter's `write-technical-docs` skill (CC BY 4.0, based on developers.google.com/style), with attribution.
  - Vale:
    - Config: `writing/vale/.vale.ini` using `errata-ai/Google` (MIT) and `vale sync`.
    - Custom style `AITells`: pivotal, a testament to, it's-not-X-it's-Y, utilize, etc., exchange metaphors, stacked hedges.
    - Rule tuning: `Google.We` off, `Google.Contractions` set to suggestion.
    - Vale is installed (3.29). Run it with `vale --output=JSON draft.md`.
- **Profiles (settings):** Writer (exists: Opus 5.5, medium, auto) drafts and fixes; Researcher gathers; Reviewer runs the self-review and perspective reviewers.
- **Authorship line** at the top of every draft: "Written by Oriol Arbusi (with AI assistance for drafting)."
- **Auto-fix policy:**
  - Vale findings and Self-review **Medium** items (craft, AI tells) and **structure** are auto-fixed by the Writer.
  - **Blocker/High** (cuts, framing, omissions) and **every unsupported claim** go to "For you". They are never auto-fixed, and nothing is invented.
- **Rounds:** up to 3 (setting), then the **perspectives review** runs automatically. Its synthesis is reported, never applied.
- **Publishing:** waits for the user's click. It uses `mcp__claude_ai_Google_Drive__create_file` (markdown → Google Doc; tested: headings, bullets, bold, tables) to create a new doc in My Drive (optional folder setting). When the brief names an existing Google Doc, the writer first reads that doc and uses its current content as `draft.md` (empty docs stay publish targets), and **Publish / Suggest changes** pushes the local changes back as **suggested edits only** (`SUGGEST`, tested) — an already-existing doc is never edited directly. The permission hook enforces this: it refuses an `update_doc` whose `documentId` is not the doc being handled, refuses any non-SUGGEST write to a doc that already existed, and never allows writing to a doc listed as a source; the only direct EDIT is the `**` cleanup on the doc `create_file` just created.
- **The author edits the doc too:** after suggestions, the author accepts or rejects them and may edit the doc by hand. Their current doc is authoritative. `last-suggested.md` remembers the draft as it was when changes were last suggested, so a later **Suggest changes** pushes only what changed in `draft.md` since then — it never reverts the author's edits or re-proposes what they rejected — and then rewrites `draft.md` as the intended result (the doc's accepted text plus the new suggestions). **Pull from Google Doc** rewrites `draft.md` from the doc's current accepted text; Ask the writer and Process comments pull first, so all later work starts from the author's version.
- **Comments (button "Process comments"):** read with `mcp__claude_ai_Google_Docs__read_doc` with `commentsIncluded`. For each comment, the Writer applies a **suggested edit** (`update_doc` with `writeControl.writeMode: "SUGGEST"`, tested) and records its explanation on the Docs page. **The connector cannot reply to comments**; the user resolves them. The Writer then pulls the doc text back into `draft.md`.
- **Connectors:** Google Docs/Drive tools are available to all agents (GLM included) via ToolSearch. Glean is not authorized; it becomes a source once the user authorizes it. Gemini is not reachable.
- **Notifications:** "Doc ready for you", "Comments processed: N suggestions".

## UI (sidebar "Docs", ⌘K, settings toggle)

- **List:** cards with a title, type, audience, stage tag, round n/3, blockers/items counts, perspectives done, **word count + reading time** versus the target, and a contextual action (Publish / Process comments / Open doc). Filter Active · All.
- **Stages:** Gathering → Drafting → Auto-review n/3 → Perspectives → **Ready for you** → Published → **N new comments** → Revising → Published.
- **New doc form:** title; type (Tech design / Scope / Free-form); audience; target length (short ≈1–2 pages / medium / long); **Your thinking** (large text); sources (one link or path per line: Google Docs, Jira, PRs, repos, local files); existing Google Doc (optional; its content becomes the draft); Start.
- **Detail view:**
  1. Header: stage, round, word count, links (Google Doc, local folder, writer session).
  2. **For you:** Blocker/High items and unsupported claims, each with a quote, **Fix it** (with a one-line instruction) and **Dismiss** (excluded from future rounds). **Fix it**, **Ask the writer**, **Publish/Suggest changes**, **Process comments** and **Pull** can be clicked while the doc is busy: they queue and run in order when the current step finishes (Stop clears the queue).
  3. **Perspectives synthesis:** raised by 2+ readers, readers who disagreed, readers who couldn't tell the ask, unused sections.
  4. **Draft:** rendered markdown with a "What changed" diff per round.
  5. **Auto-fix log:** collapsed.
  6. **Comments** (after publishing): per comment, its resolution (suggested edit made / not changed, with the reason) and a link.
  7. **Actions:** Publish to Google Docs · Suggest changes · Pull from Google Doc · Process comments · Ask the writer… · Run review again.

## Settings additions

Writing folder (`~/Documents/writing-docs`), max auto-review rounds (3), Writer profile name (Writer), optional Drive folder ID for new docs, and a feature toggle "Docs page".

## Build phases

1. **Rules + local loop:**
   - Write the `writing/` rules, the Vale config and the AITells style.
   - Add state (`docs` in state.json), a Docs RPC and the New doc form.
   - Pipeline: gather (Researcher, background) → draft (Writer) → per round: Vale (deterministic) plus a self-review reviewer (JSON findings with severity, quote and fixability) → Writer fixes the auto-fixable ones → commit. Stop at clean or 3 rounds.
2. **Perspectives + detail view:** 4–6 parallel Reviewer agents (personas chosen from the audience) and a synthesis agent; the detail view; Fix it / Dismiss; Ask the writer; Run review again; word count.
3. **Google Docs:** Publish (create, or fill an existing doc); Process comments (read comments, suggested edits per comment, explanations on the page, pull the text back into the draft); notifications. Then a README section and an overview update.

## Implementation notes (reuse from existing code)

- Agent job pattern: `launchJob`/`onJobDone`-style hooks keyed by metadata `role` (see `server/oncall/core.ts`). **Only collect the first completion** (`state === "running"` guard).
- Wait for agent turns robustly as in `server/drafts.ts` `askReviewer` (it handles `status: "permission"`, timeouts, and one JSON retry), and use `extractJsonObject` from `server/json.ts`.
- Read-only reviewers go through `answerReadOnly` (`server/review-loop.ts`). The Writer runs in auto mode in the doc folder.
- Use a plain render-function pattern in screens (no nested component types), `Markdown` from `@getpaseo/plugin/client/ui`, and buttons with `alignSelf: flex-start`.
- Commit and push to `oarbusi/paseo-orchestrator` after each phase. The plugin is installed from `~/Documents/ai-workspace/paseo-orchestrator` (`paseo plugin reload paseo-orchestrator`; CLI `/Applications/Paseo.app/Contents/Resources/bin/paseo`).
