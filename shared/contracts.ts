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
  reviewState: z.enum(["reviewing", "done", "needs-attention", "archived", "missing", "not-in-paseo", "awaiting-input"]),
  suggestedAction: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).nullable(),
  summary: z.string().nullable(),
  prState: z.enum(["OPEN", "MERGED", "CLOSED", "UNKNOWN"]),
  seen: z.boolean(),
  reviewCount: z.number(),
  /** For "not-in-paseo": whether a clone already exists under ~/Documents/repositories. */
  localClone: z.boolean(),
  hidden: z.boolean(),
  /** When the plugin saw the PR merged/closed (null while open). */
  closedAt: z.string().nullable(),
  myAction: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]).nullable(),
  draft: z
    .object({ state: z.enum(["drafting", "drafted", "failed"]), url: z.string().nullable(), message: z.string().nullable() })
    .nullable(),
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const babysatItemSchema = z.object({
  agentId: z.string(),
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED", "UNKNOWN"]),
  isDraft: z.boolean(),
  ci: z.enum(["SUCCESS", "FAILURE", "PENDING", "NONE"]),
  unaddressed: z.number().nullable(),
  ciFixAttempts: z.number(),
  ciLimitReached: z.boolean(),
  updatedAt: z.string(),
});
export type BabysatItem = z.infer<typeof babysatItemSchema>;

export const listReviewsRpc = defineRpc({
  name: "orchestrator.reviews.list",
  input: z.object({}),
  output: z.object({
    items: z.array(reviewItemSchema),
    unseen: z.number(),
    agreement: z.object({ compared: z.number(), agreed: z.number() }),
    /** Days after which merged/closed reviews leave the All tab. */
    allTabClosedDays: z.number(),
    babysat: z.array(babysatItemSchema),
  }),
});

export const markSeenRpc = defineRpc({
  name: "orchestrator.reviews.mark-seen",
  input: z.object({ keys: z.array(z.string()), seen: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

export const draftReviewRpc = defineRpc({
  name: "orchestrator.reviews.draft",
  input: z.object({ key: z.string() }),
  output: z.object({ started: z.boolean(), message: z.string() }),
});

export const babysitStartRpc = defineRpc({
  name: "orchestrator.babysit.start",
  input: z.object({ url: z.string() }),
  output: z.object({ started: z.boolean(), message: z.string(), agentId: z.string().optional() }),
});

export const babysitCandidateSchema = z.object({
  url: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  isDraft: z.boolean(),
  /** Agent already babysitting this PR, if any. */
  babysitterId: z.string().nullable(),
  /** Why this PR can't be babysat (not a local project, or excluded from worktrees), or null. */
  blockedReason: z.string().nullable(),
});
export type BabysitCandidate = z.infer<typeof babysitCandidateSchema>;

export const babysitCandidatesRpc = defineRpc({
  name: "orchestrator.babysit.candidates",
  input: z.object({}),
  output: z.object({ items: z.array(babysitCandidateSchema) }),
});

export const startPendingReviewRpc = defineRpc({
  name: "orchestrator.reviews.start-pending",
  input: z.object({ key: z.string(), mode: z.enum(["add-repo", "diff-only", "start"]), notes: z.string().optional() }),
  output: z.object({ started: z.boolean(), message: z.string() }),
});

export const hideReviewsRpc = defineRpc({
  name: "orchestrator.reviews.hide",
  input: z.object({ keys: z.array(z.string()), hidden: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

export const ticketSchema = z.object({
  key: z.string(),
  url: z.string(),
  rank: z.number(),
  summary: z.string(),
  type: z.string(),
  priority: z.string(),
  components: z.array(z.string()),
  repo: z.string().nullable(),
  repoSource: z.enum(["component", "agent"]),
  /** False once the ticket left Ready for Work (e.g. started → In Progress). */
  inQueue: z.boolean(),
  hidden: z.boolean(),
  triage: z.object({
    state: z.enum(["pending", "running", "done", "failed"]),
    effort: z.enum(["quick", "medium", "needs-detail", "non-coding"]).nullable(),
    confidence: z.enum(["low", "medium", "high"]).nullable(),
    summary: z.string().nullable(),
    approach: z.array(z.string()),
    files: z.array(z.string()),
    questions: z.array(z.string()),
    error: z.string().nullable(),
  }),
  started: z
    .object({ at: z.string(), mode: z.enum(["implement", "plan"]), agentId: z.string(), jira: z.string() })
    .nullable(),
});
export type Ticket = z.infer<typeof ticketSchema>;

export const nonEpicViewRpc = defineRpc({
  name: "orchestrator.nonepic.view",
  input: z.object({}),
  output: z.object({
    status: z.enum(["idle", "fetching", "triaging"]),
    runAt: z.string().nullable(),
    total: z.number().nullable(),
    error: z.string().nullable(),
    tickets: z.array(ticketSchema),
  }),
});

const actionResult = z.object({ started: z.boolean(), message: z.string(), agentId: z.string().optional() });

export const nonEpicTriageRpc = defineRpc({ name: "orchestrator.nonepic.triage", input: z.object({}), output: actionResult });
export const nonEpicRetriageRpc = defineRpc({ name: "orchestrator.nonepic.retriage", input: z.object({ key: z.string() }), output: actionResult });
export const nonEpicStartRpc = defineRpc({ name: "orchestrator.nonepic.start", input: z.object({ key: z.string() }), output: actionResult });
export const nonEpicHideRpc = defineRpc({
  name: "orchestrator.nonepic.hide",
  input: z.object({ keys: z.array(z.string()), hidden: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});
