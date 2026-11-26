import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { STATE_DIR } from "./config";

/** Helper scripts are written to disk on startup so agents can run them by absolute path. */
export const BIN_DIR = join(STATE_DIR, "bin");
export const PR_UNADDRESSED = join(BIN_DIR, "pr-unaddressed");
export const PR_REPLY = join(BIN_DIR, "pr-reply");

// Lists review threads and conversation comments on a PR that still need a response.
// A thread is unaddressed when it is unresolved and its last comment is not by the PR author.
// A conversation comment (or review body) is unaddressed when it is by someone else, is not a bot,
// and the PR author has not commented after it.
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
        comments(first:50){nodes{author{login __typename} body url createdAt}}
      }}
      comments(last:100){nodes{author{login __typename} body url createdAt}}
      reviews(last:50){nodes{author{login __typename} state body url submittedAt}}
    }
  }
}' | jq '
  def bot: (.author.__typename == "Bot") or ((.author.login // "") | test("\\[bot\\]$|bot$|^svc-"; "i"));
  .data.repository.pullRequest as $pr
  | $pr.author.login as $me
  | ([ $pr.comments.nodes[] | select(.author.login == $me) | .createdAt ] | max // "") as $lastMine
  | {
      threads: [ $pr.reviewThreads.nodes[]
        | select(.isResolved | not)
        | select((.comments.nodes | last | .author.login) != $me)
        | { id, path, line, outdated: .isOutdated,
            comments: [ .comments.nodes[] | { author: .author.login, body, url } ] } ],
      conversation: [
        ( $pr.comments.nodes[] | {author: .author, body, url, at: .createdAt} ),
        ( $pr.reviews.nodes[] | select(.state != "APPROVED") | select((.body // "") != "") | {author: .author, body, url, at: .submittedAt, state} )
        | select(.author.login != $me) | select(bot | not) | select(.at > $lastMine)
        | { id: .url, author: .author.login, body, url, state } ]
    }'
`;

// Replies to a review thread (PRRT_ id) or to a conversation comment (its URL).
const prReply = String.raw`#!/usr/bin/env bash
set -euo pipefail
url="\${1:?usage: pr-reply <pr-url> <thread-id|comment-url> <body>}"
target="\${2:?missing thread id or comment url}"
body="\${3:?missing body}"
if [[ "$target" == PRRT_* ]]; then
  gh api graphql -F thread="$target" -F body="$body" -f query='
mutation($thread:ID!,$body:String!){
  addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread, body:$body}){comment{url}}
}' --jq '.data.addPullRequestReviewThreadReply.comment.url'
else
  gh pr comment "$url" --body "> Re: $target

$body"
fi
`;

export async function installScripts(): Promise<void> {
  await mkdir(BIN_DIR, { recursive: true });
  for (const [path, content] of [
    [PR_UNADDRESSED, prUnaddressed],
    [PR_REPLY, prReply],
  ] as const) {
    await writeFile(path, content.replace(/\\\$\{/g, "${"));
    await chmod(path, 0o755);
  }
}
