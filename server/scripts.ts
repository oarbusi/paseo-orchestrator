import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { JIRA_BASE, JIRA_KEYCHAIN_SERVICE, JIRA_PROJECTS, STATE_DIR } from "./config";
import { JIRA_MCP_SERVER } from "./jira-mcp-source";

/** Helper scripts are written to disk on startup so agents can run them by absolute path. */
export const BIN_DIR = join(STATE_DIR, "bin");
export const PR_UNADDRESSED = join(BIN_DIR, "pr-unaddressed");
export const PR_REPLY = join(BIN_DIR, "pr-reply");
export const PR_RESOLVE = join(BIN_DIR, "pr-resolve");
export const PR_OWNER_DONE = join(BIN_DIR, "pr-owner-done");
/** Read-only Jira MCP server (stdio), injected into every agent. */
export const JIRA_MCP = join(BIN_DIR, "jira-mcp.mjs");
/** Replies waiting for the user's approval (written by pr-reply). */
export const REPLY_DRAFTS_DIR = join(STATE_DIR, "reply-drafts");
/** Log of the user's own comments the agent handled and removed (written by pr-owner-done). */
export const OWNER_COMMENTS_LOG = join(STATE_DIR, "owner-comments.jsonl");

/**
 * Hidden marker on every reply the orchestrator's agents post. Agents use the user's own GitHub
 * account, so the marker is what separates their replies from the user's own comments.
 */
export const REPLY_MARKER = "<!-- paseo-orchestrator -->";
/** Agent replies posted before the marker existed are recognized by date. */
const MARKER_SINCE = "2026-12-02T09:52:05Z";

// Lists review threads and conversation comments on a PR that still need a response.
// "Ours" = a reply posted by the orchestrator's agent (PR author's account + marker; before the marker
// existed, a comment from that account that looks like a reply). Everything else, including the PR owner's own comments, needs a response.
// A thread is unaddressed when it is unresolved and its last comment is not ours.
// A conversation comment (or review body) is unaddressed when it is not ours, not a bot, and no
// reply of ours came after it.
const prUnaddressed = String.raw`#!/usr/bin/env bash
set -euo pipefail
url="\${1:?usage: pr-unaddressed <pr-url>}"
if [[ ! "$url" =~ github\.com/([^/]+)/([^/]+)/pull/([0-9]+) ]]; then
  echo "not a GitHub PR URL: $url" >&2; exit 2
fi
owner="\${BASH_REMATCH[1]}"; repo="\${BASH_REMATCH[2]}"; number="\${BASH_REMATCH[3]}"
gh api graphql -F owner="$owner" -F repo="$repo" -F number="$number" -f query='
query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      author{login}
      reviewThreads(first:100){nodes{
        id isResolved isOutdated path line
        comments(first:50){nodes{id state author{login __typename} body url createdAt}}
      }}
      comments(last:100){nodes{id author{login __typename} body url createdAt}}
      reviews(last:50){nodes{id author{login __typename} state body url submittedAt}}
    }
  }
}' | jq '
  def bot: (.author.__typename == "Bot") or ((.author.login // "") | test("\\[bot\\]$|bot$|^svc-"; "i"));
  # Older agent replies (before the marker) look like replies: "Fixed in <sha>", "> Re: …", or an answer inside a thread.
  def ours($me; $reply): (.author.login == $me) and (
    ((.body // "") | contains("MARKER"))
    or (((.createdAt // .submittedAt // .at // "9999") < "SINCE") and ($reply or ((.body // "") | test("^(Fixed in [0-9a-f]{7,}|> Re: )")))));
  def mentions: ((.body // "") | test("(^|[^\\w\\x60])@[A-Za-z0-9][A-Za-z0-9-]*"));
  def marked: ((.body // "") | contains("MARKER"));
  .data.repository.pullRequest as $pr
  | $pr.author.login as $me
  | ([ $pr.comments.nodes[] | select(ours($me; false)) | .createdAt ] | max // "") as $lastOurs
  | {
      owner: $me,
      threads: [ $pr.reviewThreads.nodes[]
        | select(.isResolved | not)
        # The user'"'"'s own unsubmitted (pending) review comments are drafts, not comments yet.
        | .comments.nodes |= map(select(.state != "PENDING"))
        | select((.comments.nodes | length) > 0)
        | select((.comments.nodes | length) as $n | .comments.nodes | last | ours($me; $n > 1) | not)
        | (.comments.nodes | all(.author.login == $me and (marked | not))) as $onlyOwner
        | { id, path, line, outdated: .isOutdated,
            fromBot: (.comments.nodes[0] | bot),
            fromOwner: (.comments.nodes[0].author.login == $me),
            # Only the user wrote here (no @mentions): an instruction for the agent, removed once done.
            ownerOnly: ($onlyOwner and (.comments.nodes | any(mentions) | not)),
            # The user takes part in a discussion with others.
            ownerInThread: (($onlyOwner | not) and (.comments.nodes | any(.author.login == $me and (marked | not)))),
            comments: [ .comments.nodes[] | { id, author: .author.login, body, url } ] } ],
      conversation: [
        ( $pr.comments.nodes[] | {nodeId: .id, author: .author, body, url, at: .createdAt, review: false} ),
        ( $pr.reviews.nodes[] | select(.state != "APPROVED" and .state != "PENDING") | select((.body // "") != "") | {nodeId: .id, author: .author, body, url, at: .submittedAt, state, review: true} )
        | select(ours($me; false) | not) | select(bot | not) | select(.at > $lastOurs)
        | . as $c
        | { id: .url, nodeId, author: .author.login, fromOwner: (.author.login == $me), body, url, state,
            ownerOnly: ((.author.login == $me) and (.review | not) and (mentions | not)
              and ([ $pr.comments.nodes[] | select(.createdAt > $c.at) | select(.author.login != $me) | select(bot | not) ] | length == 0)) } ]
    }'
`;

// Replies to a review thread (PRRT_ id) or to a conversation comment (its URL), as the user.
// Posted right away only when low-risk: "Fixed in <sha>: …" replies and replies on bot threads.
// Replying on a bot-started thread also resolves it (handled); people's threads stay open.
// Anything else is saved as a draft for the user to approve on the My PRs page.
const prReply = String.raw`#!/usr/bin/env bash
set -euo pipefail
url="\${1:?usage: pr-reply <pr-url> <thread-id|comment-url> <body>}"
target="\${2:?missing thread id or comment url}"
body="\${3:?missing body}"
post=0
bot_thread=0
ctx='{}'
if [[ "$target" == PRRT_* ]]; then
  info=$(gh api graphql -f thread="$target" -f query='query($thread:ID!){ node(id:$thread){ ... on PullRequestReviewThread { path line first: comments(first:1){ nodes { author { login __typename } } } last: comments(last:1){ nodes { author { login } body } } } } }')
  login=$(jq -r '.data.node.first.nodes[0].author.login // ""' <<<"$info")
  type=$(jq -r '.data.node.first.nodes[0].author.__typename // ""' <<<"$info")
  ctx=$(jq -c '{path: .data.node.path, line: .data.node.line, author: .data.node.last.nodes[0].author.login, snippet: ((.data.node.last.nodes[0].body // "")[0:400])}' <<<"$info")
  if [[ "$type" == "Bot" || "$login" =~ (\[bot\]$|[Bb]ot$|^svc-) ]]; then post=1; bot_thread=1; fi
fi
if [[ -n "\${PASEO_FORCE_POST:-}" ]]; then post=1
elif [[ "$body" =~ ^Fixed\ in\ [0-9a-f]{7,} ]]; then post=1
fi
if [[ $post == 0 ]]; then
  mkdir -p "__DRAFTS__"
  id="$(date +%s)-$RANDOM"
  jq -n --arg id "$id" --arg pr "$url" --arg target "$target" --arg body "$body" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson ctx "$ctx" \
    '{id:$id, pr:$pr, target:$target, body:$body, createdAt:$at, context:$ctx}' > "__DRAFTS__/$id.json"
  echo "Saved as a draft for the user to approve (not posted yet). This is expected for replies other than \"Fixed in <sha>\" and bot threads; do not post it another way."
  exit 0
fi
body="$body

MARKER"
if [[ "$target" == PRRT_* ]]; then
  gh api graphql -f thread="$target" -f body="$body" -f query='
mutation($thread:ID!,$body:String!){
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread, body:$body}){comment{url}}
}' --jq '.data.addPullRequestReviewThreadReply.comment.url'
  # A bot's thread is handled once answered: resolve it. Threads started by people are left for them.
  if [[ $bot_thread == 1 ]]; then
    gh api graphql -f thread="$target" -f query='
mutation($thread:ID!){ resolveReviewThread(input:{threadId:$thread}){ thread { isResolved } } }' >/dev/null && echo "resolved (bot thread)"
  fi
else
  gh pr comment "$url" --body "> Re: $target

$body"
fi
`;

// The user's own comment was an instruction for the agent: once it is done, log it and delete the
// comment (or the user-only thread). Refuses when anyone else took part, when it @mentions people,
// or when it is a pending (unsubmitted) review comment.
const prOwnerDone = String.raw`#!/usr/bin/env bash
set -euo pipefail
url="\${1:?usage: pr-owner-done <pr-url> <thread-id (PRRT_)|comment node id (IC_)> <what you did>}"
target="\${2:?missing thread or comment id}"
done_text="\${3:?missing what you did}"
if [[ ! "$url" =~ github\.com/([^/]+)/([^/]+)/pull/([0-9]+) ]]; then echo "not a GitHub PR URL: $url" >&2; exit 2; fi
owner="\${BASH_REMATCH[1]}"; repo="\${BASH_REMATCH[2]}"; number="\${BASH_REMATCH[3]}"
me=$(gh pr view "$url" --json author --jq .author.login)
mention='(^|[^\w\x60])@[A-Za-z0-9][A-Za-z0-9-]*'
if [[ "$target" == PRRT_* ]]; then
  info=$(gh api graphql -f id="$target" -f query='query($id:ID!){node(id:$id){... on PullRequestReviewThread{ comments(first:50){nodes{id state body author{login}}}}}}')
  others=$(jq --arg me "$me" '[.data.node.comments.nodes[] | select(.author.login != $me or (.body | contains("MARKER")))] | length' <<<"$info")
  pending=$(jq '[.data.node.comments.nodes[] | select(.state == "PENDING")] | length' <<<"$info")
  mentions=$(jq --arg re "$mention" '[.data.node.comments.nodes[] | select(.body | test($re))] | length' <<<"$info")
  if [[ "$others" != "0" ]]; then echo "refused: others replied in this thread; reply to the discussion with pr-reply instead." >&2; exit 3; fi
  if [[ "$pending" != "0" ]]; then echo "refused: the thread has pending (unsubmitted) review comments." >&2; exit 3; fi
  if [[ "$mentions" != "0" ]]; then echo "refused: the comment mentions people, so it stays." >&2; exit 3; fi
  original=$(jq -r '[.data.node.comments.nodes[].body] | join("\n---\n")' <<<"$info")
  for id in $(jq -r '.data.node.comments.nodes[].id' <<<"$info"); do
    gh api graphql -f id="$id" -f query='mutation($id:ID!){deletePullRequestReviewComment(input:{id:$id}){clientMutationId}}' >/dev/null
  done
elif [[ "$target" == IC_* ]]; then
  info=$(gh api graphql -f id="$target" -f query='query($id:ID!){node(id:$id){... on IssueComment{ body createdAt author{login} }}}')
  author=$(jq -r '.data.node.author.login // ""' <<<"$info")
  original=$(jq -r '.data.node.body // ""' <<<"$info")
  at=$(jq -r '.data.node.createdAt // ""' <<<"$info")
  if [[ "$author" != "$me" ]] || grep -q "MARKER" <<<"$original"; then echo "refused: not the user's own comment." >&2; exit 3; fi
  if jq -e --arg re "$mention" '.data.node.body | test($re)' <<<"$info" >/dev/null; then echo "refused: the comment mentions people, so it stays." >&2; exit 3; fi
  later=$(gh api graphql -F owner="$owner" -F repo="$repo" -F number="$number" -f query='query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){comments(last:100){nodes{createdAt author{login __typename}}}}}}' \
    | jq --arg me "$me" --arg at "$at" '[.data.repository.pullRequest.comments.nodes[] | select(.createdAt > $at) | select(.author.login != $me) | select(.author.__typename != "Bot") | select((.author.login // "") | test("\\[bot\\]$|bot$|^svc-"; "i") | not)] | length')
  if [[ "$later" != "0" ]]; then echo "refused: others commented after it; reply instead." >&2; exit 3; fi
  gh api graphql -f id="$target" -f query='mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}' >/dev/null
else
  echo "refused: pass a review thread id (PRRT_...) or a conversation comment node id (IC_...)." >&2; exit 2
fi
mkdir -p "__STATEDIR__"
jq -nc --arg pr "$url" --arg comment "$original" --arg done "$done_text" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '{pr:$pr, comment:$comment, done:$done, at:$at}' >> "__STATEDIR__/owner-comments.jsonl"
echo "Done: the user's comment was handled, logged for them, and removed from the PR."
`;

// Resolves a review thread, but only when the thread was started by a bot. Threads from people are
// left for the original commenter to resolve; the script refuses them.
const prResolve = String.raw`#!/usr/bin/env bash
set -euo pipefail
thread="\${1:?usage: pr-resolve <thread-id>}"
info=$(gh api graphql -F thread="$thread" -f query='
query($thread:ID!){ node(id:$thread){ ... on PullRequestReviewThread {
  isResolved comments(first:1){ nodes { author { login __typename } } } } } }')
login=$(jq -r '.data.node.comments.nodes[0].author.login // ""' <<<"$info")
type=$(jq -r '.data.node.comments.nodes[0].author.__typename // ""' <<<"$info")
if [[ "$(jq -r '.data.node.isResolved' <<<"$info")" == "true" ]]; then echo "already resolved"; exit 0; fi
if [[ "$type" != "Bot" && ! "$login" =~ (\[bot\]$|[Bb]ot$|^svc-) ]]; then
  echo "refused: thread was started by @$login (a person). Reply and let them resolve it." >&2; exit 3
fi
gh api graphql -F thread="$thread" -f query='
mutation($thread:ID!){ resolveReviewThread(input:{threadId:$thread}){ thread { isResolved } } }' --jq '.data.resolveReviewThread.thread.isResolved' >/dev/null
echo "resolved (started by @$login)"
`;

export async function installScripts(): Promise<void> {
  await mkdir(BIN_DIR, { recursive: true });
  for (const [path, content] of [
    [PR_UNADDRESSED, prUnaddressed],
    [PR_REPLY, prReply],
    [PR_RESOLVE, prResolve],
    [PR_OWNER_DONE, prOwnerDone],
  ] as const) {
    await writeFile(path, content.replace(/\\\$\{/g, "${").replaceAll("MARKER", REPLY_MARKER).replaceAll("SINCE", MARKER_SINCE).replaceAll("__DRAFTS__", REPLY_DRAFTS_DIR).replaceAll("__STATEDIR__", STATE_DIR));
    await chmod(path, 0o755);
  }
  await writeFile(
    JIRA_MCP,
    JIRA_MCP_SERVER.replaceAll("__BASE__", JIRA_BASE)
      .replaceAll("__SERVICE__", JIRA_KEYCHAIN_SERVICE)
      .replaceAll("__PROJECTS__", JSON.stringify(JIRA_PROJECTS)),
  );
  await chmod(JIRA_MCP, 0o755);
}

let installed: Promise<void> | null = null;
/** Installs the helper scripts once; hooks await this so the MCP file exists before an agent opens. */
export function ensureScripts(): Promise<void> {
  installed ??= installScripts();
  return installed;
}
