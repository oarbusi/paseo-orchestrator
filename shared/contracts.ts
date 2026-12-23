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
  reviewState: z.enum(["reviewing", "done", "needs-attention", "archived", "missing", "not-in-paseo", "awaiting-input", "not-started"]),
  suggestedAction: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).nullable(),
  summary: z.string().nullable(),
  /** Finding counts from the reviewer's FINDINGS line (null on older reviews). */
  findings: z.object({ blocker: z.number(), major: z.number(), minor: z.number(), question: z.number() }).nullable(),
  prState: z.enum(["OPEN", "MERGED", "CLOSED", "UNKNOWN"]),
  /** Open PR that is (back) in draft. */
  isDraft: z.boolean(),
  /** The PR head moved since the last review: what is on GitHub is not what was reviewed. */
  newCommits: z.boolean(),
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
    agreement: z.object({
      compared: z.number(),
      agreed: z.number(),
      /** Agreement per review month ("YYYY-MM"), ascending, so the client can show a trend. */
      monthly: z.array(z.object({ month: z.string(), compared: z.number(), agreed: z.number() })),
    }),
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

/** Force a re-review of a tracked PR ("Re-review" buttons on the PR card): the full diff, or only commits pushed since the last review. */
export const reReviewRpc = defineRpc({
  name: "orchestrator.reviews.rereview",
  input: z.object({ key: z.string(), mode: z.enum(["full", "incremental"]) }),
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
    /** Triage recommends Plan first. */
    planFirst: z.boolean(),
    planFirstReason: z.string().nullable(),
    /** Non-coding tickets: an agent can execute this end to end. Null on triages from before the field existed. */
    agentRunnable: z.boolean().nullable(),
    agentRunnableReason: z.string().nullable(),
    /** Jira ticket was updated after this triage was done: worth considering a re-triage. */
    updatedSinceTriage: z.boolean(),
  }),
  started: z
    .object({
      at: z.string(),
      mode: z.enum(["implement", "plan", "run"]),
      agentId: z.string(),
      jira: z.string(),
      /** Set once the runner's final report was posted to the Jira ticket. */
      reportPostedAt: z.string().nullable(),
      reportUrl: z.string().nullable(),
    })
    .nullable(),
  /** Current Jira status for started tickets; done = closed/resolved. */
  jira: z.object({ status: z.string(), done: z.boolean() }).nullable(),
  /** PR opened from the ticket's branch, once there is one. */
  pr: z
    .object({
      url: z.string(),
      number: z.number(),
      state: z.enum(["OPEN", "MERGED", "CLOSED"]),
      isDraft: z.boolean(),
      ci: z.enum(["SUCCESS", "FAILURE", "PENDING", "NONE"]),
      reviewDecision: z.string().nullable(),
      mergeState: z.string(),
      label: z.string(),
      readyToMerge: z.boolean(),
    })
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
/** mode: "implement" (Implementer directly), "plan" (strong model plans, you confirm, it implements; always reviewed) or "run" (non-coding, agent executes the runbook and reports). Default: triage's recommendation. */
export const nonEpicStartRpc = defineRpc({
  name: "orchestrator.nonepic.start",
  input: z.object({ key: z.string(), mode: z.enum(["implement", "plan", "run"]).optional() }),
  output: actionResult,
});
export const nonEpicHideRpc = defineRpc({
  name: "orchestrator.nonepic.hide",
  input: z.object({ keys: z.array(z.string()), hidden: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

// ---------- on-call ----------

const oncallJob = z
  .object({
    id: z.string(),
    state: z.enum(["running", "done", "failed"]),
    agentId: z.string().nullable(),
    startedAt: z.string(),
    text: z.string().nullable(),
    error: z.string().nullable(),
    triage: z
      .object({
        summary: z.string(),
        waitingOn: z.enum(["team", "reporter", "unclear"]),
        confidence: z.enum(["low", "medium", "high"]),
        product: z.string(),
        requiredInfo: z.array(z.object({ item: z.string(), status: z.enum(["provided", "partial", "missing"]) })),
        analysis: z.string(),
        reply: z.object({ destination: z.enum(["jira", "github"]), target: z.string(), body: z.string() }).nullable(),
        nextActions: z.array(z.string()),
        /** The single action the on-call engineer should take first. */
        recommendation: z.enum(["reply", "ask-info", "repro", "fix", "none"]),
        recommendationReason: z.string(),
        /** Self-contained brief for a repro agent, when a reproduction would settle the question. */
        repro: z.object({ prompt: z.string() }).nullable(),
        fixable: z.boolean(),
        repo: z.string().nullable(),
      })
      .nullable(),
    stage: z.enum(["reviewing", "fixing"]).nullable().optional(),
    review: z
      .object({
        at: z.string(),
        summary: z.string(),
        findings: z.array(
          z.object({
            id: z.string(),
            source: z.enum(["vale", "self-review"]),
            rule: z.string(),
            severity: z.enum(["blocker", "high", "medium", "low"]),
            where: z.enum(["analysis", "reply"]),
            quote: z.string(),
            issue: z.string(),
            suggestion: z.string().optional(),
            line: z.number().optional(),
          }),
        ),
        forYou: z.array(
          z.object({
            id: z.string(),
            source: z.enum(["vale", "self-review"]),
            rule: z.string(),
            severity: z.enum(["blocker", "high", "medium", "low"]),
            where: z.enum(["analysis", "reply"]),
            quote: z.string(),
            issue: z.string(),
            suggestion: z.string().optional(),
            line: z.number().optional(),
          }),
        ),
        autoFixed: z.number(),
        fixLog: z.string(),
        valeBefore: z.number(),
        valeAfter: z.number(),
        remainingVale: z.array(
          z.object({
            id: z.string(),
            source: z.enum(["vale", "self-review"]),
            rule: z.string(),
            severity: z.enum(["blocker", "high", "medium", "low"]),
            where: z.enum(["analysis", "reply"]),
            quote: z.string(),
            issue: z.string(),
            suggestion: z.string().optional(),
            line: z.number().optional(),
          }),
        ),
        clean: z.boolean(),
      })
      .nullable()
      .optional(),
    posted: z.object({ url: z.string(), at: z.string() }).nullable(),
    fix: z.object({ agentId: z.string(), branch: z.string(), at: z.string() }).nullable(),
    /** Repro agent spawned from the triage, linked back to this job. */
    repro: z
      .object({
        agentId: z.string(),
        branch: z.string().nullable(),
        at: z.string(),
        state: z.enum(["running", "done", "failed"]),
        result: z.string().optional(),
        error: z.string().optional(),
      })
      .nullable(),
    /** A short info request was posted on the ticket. */
    infoAsked: z.object({ at: z.string(), url: z.string() }).nullable(),
    /** Internal CLOUDP tracking ticket created from this triage. */
    cloudpD: z.object({ key: z.string(), url: z.string(), at: z.string() }).nullable(),
    merged: z.object({ at: z.string(), message: z.string() }).nullable(),
    verdict: z
      .object({
        action: z.enum(["fix", "covered", "dismiss", "none", "wait"]),
        kind: z.enum(["bump", "code"]).nullable(),
        repo: z.string().nullable(),
        summary: z.string(),
        fix: z.string(),
        coveredBy: z.string().nullable(),
        alert: z.object({ type: z.enum(["dependabot", "code-scanning"]), number: z.number() }).nullable(),
        dismissReason: z.string().nullable(),
        dismissComment: z.string(),
        risk: z.string(),
        urgency: z.enum(["now", "this-week", "can-wait"]),
      })
      .nullable(),
    dismissed: z.object({ at: z.string(), url: z.string() }).nullable(),
    /** Structured bot-PR verdict; older jobs fall back to the RECOMMENDATION line in the analysis text. */
    prVerdict: z.object({ recommendation: z.enum(["merge", "fix", "wait"]), rationale: z.string() }).nullable(),
  })
  .nullable();
export type OncallJobView = z.infer<typeof oncallJob>;

export const oncallViewRpc = defineRpc({
  name: "orchestrator.oncall.view",
  input: z.object({}),
  output: z.object({
    status: z.enum(["on-call", "covering", "week-off-hours", "off"]),
    hours: z.string(),
    thisWeek: z.boolean(),
    week: z.string(),
    covers: z.array(z.object({ from: z.string(), until: z.string() })),
    helpLastPoll: z.string().nullable(),
    helpError: z.string().nullable(),
    dashboard: z.object({ fetchedAt: z.string(), updated: z.string().nullable(), sha: z.string().nullable(), error: z.string().optional() }).nullable(),
    startHere: z.string().nullable(),
    /** Dashboard items hidden because GitHub shows them merged/closed/fixed since publication. */
    resolvedSincePublished: z.object({ prs: z.number(), issues: z.number(), alerts: z.number() }),
    help: z.array(
      z.object({
        key: z.string(),
        url: z.string(),
        summary: z.string(),
        status: z.string(),
        priority: z.string(),
        type: z.string(),
        assignee: z.string().nullable(),
        reporter: z.string().nullable(),
        updated: z.string(),
        picked: z.boolean(),
        active: z.boolean(),
        job: oncallJob,
      }),
    ),
    issues: z.array(
      z.object({
        url: z.string(),
        label: z.string(),
        tickets: z.array(z.object({ key: z.string(), url: z.string() })),
        status: z.string(),
        description: z.string(),
        /** Set when the team is already handling it (assigned, blocked, in progress, or a teammate replied last). */
        handledReason: z.string().nullable(),
        job: oncallJob,
      }),
    ),
    botPrs: z.array(
      z.object({
        url: z.string(),
        label: z.string(),
        title: z.string(),
        opened: z.string(),
        ci: z.string(),
        size: z.string(),
        bucket: z.string(),
        notes: z.string(),
        safe: z.boolean(),
        /** Approved by you but waiting on another required reviewer, auto-merge, etc. */
        reviewLabel: z.string().nullable(),
        needsOthers: z.boolean(),
        job: oncallJob,
      }),
    ),
    security: z.array(
      z.object({
        key: z.string(),
        repo: z.string(),
        scope: z.string(),
        scopeUrl: z.string().nullable(),
        severity: z.string(),
        rule: z.string(),
        ruleUrl: z.string().nullable(),
        description: z.string(),
        firstOpened: z.string(),
        job: oncallJob,
      }),
    ),
    tests: z.array(z.object({ date: z.string(), runUrl: z.string(), run: z.string(), status: z.string(), summary: z.string(), job: oncallJob })),
    humanPrsSummary: z.string().nullable(),
    duties: z.array(z.object({ index: z.string(), text: z.string(), done: z.boolean() })),
    weekly: oncallJob,
  }),
});

const okMessage = z.object({ ok: z.boolean(), message: z.string(), agentId: z.string().optional() });
export const oncallSyncRpc = defineRpc({ name: "orchestrator.oncall.sync", input: z.object({}), output: okMessage });
export const oncallWeekRpc = defineRpc({ name: "orchestrator.oncall.week", input: z.object({ on: z.boolean() }), output: okMessage });
export const oncallCoverRpc = defineRpc({ name: "orchestrator.oncall.cover", input: z.object({ day: z.string().optional() }), output: okMessage });
export const oncallUncoverRpc = defineRpc({ name: "orchestrator.oncall.uncover", input: z.object({ from: z.string() }), output: okMessage });
export const oncallPickRpc = defineRpc({ name: "orchestrator.oncall.pick", input: z.object({ key: z.string() }), output: okMessage });
export const oncallUnpickRpc = defineRpc({ name: "orchestrator.oncall.unpick", input: z.object({ key: z.string() }), output: okMessage });
export const oncallRunJobRpc = defineRpc({
  name: "orchestrator.oncall.run-job",
  input: z.object({ kind: z.enum(["help-triage", "issue-triage", "botpr-analysis", "test-investigation", "security-analysis"]), target: z.string() }),
  output: okMessage,
});
export const oncallPostReplyRpc = defineRpc({ name: "orchestrator.oncall.post-reply", input: z.object({ jobId: z.string(), body: z.string() }), output: okMessage });
export const oncallStartFixRpc = defineRpc({ name: "orchestrator.oncall.start-fix", input: z.object({ jobId: z.string() }), output: okMessage });
/** Spawns the repro agent the triage's brief describes, linked back to the job. */
export const oncallStartReproRpc = defineRpc({ name: "orchestrator.oncall.start-repro", input: z.object({ jobId: z.string() }), output: okMessage });
/** Posts a short info request on the ticket (composed client-side from the missing requiredInfo). */
export const oncallAskInfoRpc = defineRpc({ name: "orchestrator.oncall.ask-info", input: z.object({ jobId: z.string(), body: z.string() }), output: okMessage });
/** Creates the internal CLOUDP tracking ticket for a triaged HELP ticket. */
export const oncallLinkCloudpRpc = defineRpc({ name: "orchestrator.oncall.link-cloudpd", input: z.object({ jobId: z.string() }), output: okMessage });
export const oncallSecurityFixRpc = defineRpc({
  name: "orchestrator.oncall.security-fix",
  input: z.object({ jobId: z.string(), mode: z.enum(["implement", "plan"]) }),
  output: okMessage,
});
export const oncallDismissAlertRpc = defineRpc({
  name: "orchestrator.oncall.dismiss-alert",
  input: z.object({ jobId: z.string(), comment: z.string() }),
  output: okMessage,
});
export const oncallMergeRpc = defineRpc({ name: "orchestrator.oncall.merge", input: z.object({ url: z.string() }), output: okMessage });
export const oncallMergeAllRpc = defineRpc({ name: "orchestrator.oncall.merge-all", input: z.object({}), output: okMessage });
export const oncallDutyRpc = defineRpc({ name: "orchestrator.oncall.duty", input: z.object({ index: z.string(), done: z.boolean() }), output: okMessage });
export const oncallWeeklyRpc = defineRpc({ name: "orchestrator.oncall.weekly", input: z.object({}), output: okMessage });

// ---------- Docs ----------

const docFinding = z.object({
  id: z.string(),
  source: z.enum(["vale", "self-review"]),
  rule: z.string(),
  severity: z.enum(["blocker", "high", "medium", "low"]),
  quote: z.string(),
  issue: z.string(),
  suggestion: z.string().optional(),
  line: z.number().optional(),
});
export type DocFindingView = z.infer<typeof docFinding>;

const docItem = z.object({
  slug: z.string(),
  title: z.string(),
  type: z.enum(["tech-design", "scope", "free-form"]),
  audience: z.string(),
  length: z.enum(["short", "medium", "long"]),
  stage: z.enum(["gathering", "drafting", "reviewing", "fixing", "perspectives", "ready", "revising", "publishing", "pulling", "commenting", "failed", "stopped"]),
  detail: z.string().nullable(),
  error: z.string().nullable(),
  rounds: z.array(
    z.object({
      n: z.number(),
      at: z.string(),
      valeAlerts: z.number(),
      findings: z.number(),
      autoFixed: z.number(),
      forYou: z.number(),
      words: z.number(),
      commit: z.string().optional(),
      fixLog: z.string().optional(),
    }),
  ),
  maxRounds: z.number(),
  words: z.number().nullable(),
  targetWords: z.object({ min: z.number(), max: z.number() }),
  forYou: z.array(docFinding),
  dir: z.string(),
  writerId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  hidden: z.boolean(),
  perspectives: z
    .object({
      state: z.enum(["running", "done", "failed"]),
      at: z.string(),
      personas: z.array(z.object({ name: z.string(), who: z.string() })),
      synthesis: z.string().optional(),
      error: z.string().optional(),
    })
    .nullable(),
  google: z.object({ docId: z.string(), url: z.string(), publishedAt: z.string(), imported: z.boolean().optional() }).nullable(),
  comments: z.array(
    z.object({
      commentId: z.string(),
      author: z.string(),
      comment: z.string(),
      quote: z.string(),
      action: z.enum(["suggested", "not-changed"]),
      explanation: z.string(),
      at: z.string(),
    }),
  ),
  commentsProcessedAt: z.string().nullable(),
  revisions: z.array(
    z.object({
      at: z.string(),
      instruction: z.string(),
      findingId: z.string().optional(),
      quote: z.string().optional(),
      reply: z.string().optional(),
      commit: z.string().optional(),
      state: z.enum(["queued", "running", "done", "failed", "skipped"]),
    }),
  ),
  /** Writer steps waiting for the current step to finish. */
  queue: z.array(z.object({ at: z.string(), kind: z.enum(["revise", "publish", "comments", "pull"]) })),
});
export type DocItem = z.infer<typeof docItem>;

export const docsListRpc = defineRpc({
  name: "orchestrator.docs.list",
  input: z.object({}),
  output: z.object({ items: z.array(docItem), valeInstalled: z.boolean() }),
});
export const docsCreateRpc = defineRpc({
  name: "orchestrator.docs.create",
  input: z.object({
    title: z.string(),
    type: z.enum(["tech-design", "scope", "free-form"]),
    audience: z.string(),
    length: z.enum(["short", "medium", "long"]),
    thinking: z.string(),
    sources: z.array(z.string()),
    existingDoc: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean(), message: z.string(), slug: z.string().optional() }),
});
export const docsResumeRpc = defineRpc({ name: "orchestrator.docs.resume", input: z.object({ slug: z.string() }), output: okMessage });
export const docsStopRpc = defineRpc({ name: "orchestrator.docs.stop", input: z.object({ slug: z.string() }), output: okMessage });
export const docsHideRpc = defineRpc({ name: "orchestrator.docs.hide", input: z.object({ slug: z.string(), hidden: z.boolean() }), output: okMessage });
export const docsDismissRpc = defineRpc({ name: "orchestrator.docs.dismiss", input: z.object({ slug: z.string(), id: z.string() }), output: okMessage });
export const docsDraftRpc = defineRpc({
  name: "orchestrator.docs.draft",
  input: z.object({ slug: z.string() }),
  output: z.object({
    markdown: z.string().nullable(),
    history: z.array(z.object({ commit: z.string(), subject: z.string(), at: z.string() })),
  }),
});
export const docsDiffRpc = defineRpc({
  name: "orchestrator.docs.diff",
  input: z.object({ slug: z.string(), commit: z.string() }),
  output: z.object({ diff: z.string() }),
});
export const docsReviseRpc = defineRpc({
  name: "orchestrator.docs.revise",
  input: z.object({ slug: z.string(), instruction: z.string(), findingId: z.string().optional() }),
  output: okMessage,
});
export const docsPublishRpc = defineRpc({ name: "orchestrator.docs.publish", input: z.object({ slug: z.string() }), output: okMessage });
export const docsPullRpc = defineRpc({ name: "orchestrator.docs.pull", input: z.object({ slug: z.string() }), output: okMessage });
export const docsCommentsRpc = defineRpc({ name: "orchestrator.docs.comments", input: z.object({ slug: z.string() }), output: okMessage });

// ---------- Replies (drafts waiting for you, your comments handled) ----------

export const repliesListRpc = defineRpc({
  name: "orchestrator.replies.list",
  input: z.object({}),
  output: z.object({
    drafts: z.array(
      z.object({
        id: z.string(),
        pr: z.string(),
        label: z.string(),
        target: z.string(),
        body: z.string(),
        createdAt: z.string(),
        where: z.string(),
        replyingTo: z.string().nullable(),
        snippet: z.string().nullable(),
      }),
    ),
    handled: z.array(z.object({ pr: z.string(), label: z.string(), comment: z.string(), done: z.string(), at: z.string() })),
  }),
});
export const repliesPostRpc = defineRpc({ name: "orchestrator.replies.post", input: z.object({ id: z.string(), body: z.string() }), output: okMessage });
export const repliesDiscardRpc = defineRpc({ name: "orchestrator.replies.discard", input: z.object({ id: z.string() }), output: okMessage });
