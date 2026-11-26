import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Reset an implementer's review rounds and run the automated review on its current diff. */
export const reviewNowRpc = defineRpc({
  name: "orchestrator.review-now",
  input: z.object({ agentId: z.string() }),
  output: z.object({ started: z.boolean(), message: z.string() }),
});

/** Run the review-requested PR poller immediately. */
export const pollNowRpc = defineRpc({
  name: "orchestrator.poll-now",
  input: z.object({}),
  output: z.object({ started: z.number(), message: z.string() }),
});

export const reviewItemSchema = z.object({
  key: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  author: z.string(),
  url: z.string(),
  at: z.string(),
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  /** "reviewing" while the reviewer runs, "done" when finished, "archived", or "missing". */
  reviewState: z.enum(["reviewing", "done", "needs-attention", "archived", "missing"]),
  suggestedAction: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).nullable(),
  summary: z.string().nullable(),
  prState: z.enum(["OPEN", "MERGED", "CLOSED", "UNKNOWN"]),
  seen: z.boolean(),
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const listReviewsRpc = defineRpc({
  name: "orchestrator.reviews.list",
  input: z.object({}),
  output: z.object({ items: z.array(reviewItemSchema), unseen: z.number() }),
});

export const markSeenRpc = defineRpc({
  name: "orchestrator.reviews.mark-seen",
  input: z.object({ keys: z.array(z.string()), seen: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});
