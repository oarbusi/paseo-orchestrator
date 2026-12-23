import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Per-user settings (Settings → Plugins → cog). Defaults suit a new teammate. */
export const orchestratorSettings = defineSettings({
  id: "orchestrator",
  scope: "host",
  version: 1,
  schema: z.object({
    features: z
      .object({
        /** Review PRs where you are a requested reviewer (poller, re-reviews, cleanup). */
        prReviews: z.boolean().default(true),
        /** Start those reviews (and re-reviews) automatically; off = list the PRs and wait for a click. */
        autoReview: z.boolean().default(true),
        /** Implementer → automated reviewer → draft PR → babysitting. */
        reviewLoop: z.boolean().default(false),
        /** Treat sessions you start by hand with the Implementer profile as loop implementers. */
        tagManualImplementerSessions: z.boolean().default(false),
        nonEpic: z.boolean().default(true),
        oncall: z.boolean().default(true),
        /** Docs page: draft written docs with agents and auto-review them against the writing rules. */
        docs: z.boolean().default(true),
        notifications: z.boolean().default(true),
      })
      .prefault({}),
    profiles: z
      .object({
        implementer: z.string().default("Implementer"),
        reviewer: z.string().default("Reviewer"),
        researcher: z.string().default("Researcher"),
        planner: z.string().default("Planner"),
        writer: z.string().default("Writer"),
      })
      .prefault({}),
    paths: z
      .object({
        /** Where your git clones live (scanned for existing clones, used for new ones). */
        reposDir: z.string().default("~/Documents/repositories"),
        /** Where agents without a checkout run. Empty = inside the plugin's data directory. */
        scratchDir: z.string().default(""),
        /** One folder (a git repo) per doc written on the Docs page. */
        writingDir: z.string().default("~/Documents/writing-docs"),
      })
      .prefault({}),
    docs: z
      .object({
        /** Automatic review-and-fix rounds before a doc is handed to you. */
        maxRounds: z.number().int().min(1).max(5).default(3),
        /** Google Drive folder ID for published docs; empty = My Drive. */
        driveFolderId: z.string().default(""),
        /** Name in the authorship line; empty = your Jira display name. */
        authorName: z.string().default(""),
      })
      .prefault({}),
    /** Repos never checked out as worktrees (too large); reviews are diff-only, no babysitting. */
    noWorktreeRepos: z.array(z.string()).default([]),
  }),
});
