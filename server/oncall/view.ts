import type { PaseoApi } from "@getpaseo/client";
import { ONCALL } from "../config";
import { loadState, type OncallJob } from "../state";
import { alertStillOpen, botPrRows, cachedDashboard, isSafeBotPr, issueStillOpen, resolvedSincePublished, section, syncOncall } from "./core";
import { mondayOf, oncallStatus } from "./schedule";

function jobView(job: OncallJob | undefined) {
  if (!job) return null;
  return {
    id: job.id,
    state: job.state,
    agentId: job.agentId ?? null,
    startedAt: job.startedAt,
    text: job.text ?? null,
    error: job.error ?? null,
    triage: job.triage ?? null,
    stage: job.stage ?? null,
    review: job.review ?? null,
    posted: job.posted ?? null,
    fix: job.fix ?? null,
    repro: job.repro ?? null,
    infoAsked: job.infoAsked ?? null,
    cloudpD: job.cloudpD ?? null,
    merged: job.merged ?? null,
    verdict: job.verdict ?? null,
    prVerdict: job.prVerdict ?? null,
    dismissed: job.dismissed ?? null,
  };
}

export async function oncallView(paseo: PaseoApi) {
  // First open after a reload: fetch the dashboard without starting any jobs.
  if (!cachedDashboard()) await syncOncall(paseo, { force: true }).catch(() => undefined);
  const { oncall } = await loadState();
  const now = new Date();
  const week = mondayOf(now);
  const jobs = oncall.jobs;

  const help = Object.values(oncall.help.items)
    .filter((i) => i.active)
    .map((i) => ({ ...i, job: jobView(jobs[`help:${i.key}`]) }));

  const issues = (section("Triage queue")?.tables[0]?.rows ?? []).filter((r) => issueStillOpen(r["GitHub issue"]?.url ?? "")).map((r) => ({
    url: r["GitHub issue"]?.url ?? "",
    label: r["GitHub issue"]?.text ?? "",
    tickets: (r.Tickets?.links ?? []).map((l) => ({ key: l.text, url: l.url })),
    status: r["Ticket status"]?.text ?? "",
    description: r.Description?.text ?? "",
    handledReason: oncall.issueHandled?.[r["GitHub issue"]?.url ?? ""]?.reason ?? null,
    job: jobView(jobs[`issue:${r["GitHub issue"]?.url}`]),
  })).filter((r) => r.url);

  const botPrs = botPrRows().map(({ review, ...r }) => ({
    ...r,
    safe: isSafeBotPr({ ...r, review }),
    reviewLabel: review?.label ?? null,
    needsOthers: review?.needsOthers ?? false,
    job: jobView(jobs[`pr:${r.url}`]),
  }));

  const security = (section("Security alerts")?.tables[0]?.rows ?? []).filter((r) => alertStillOpen(r)).map((r) => {
    const key = `${r.Repo?.text}:${r.Rule?.text}`;
    return {
      key,
      repo: r.Repo?.text ?? "",
      scope: r.Scope?.text ?? "",
      scopeUrl: r.Scope?.url ?? null,
      severity: r.Severity?.text ?? "",
      rule: r.Rule?.text ?? "",
      ruleUrl: r.Rule?.url ?? null,
      description: r.Description?.text ?? "",
      firstOpened: r["First opened"]?.text ?? "",
      job: jobView(jobs[`sec:${key}`]),
    };
  });

  const tests = (section("Test Suite")?.tables[0]?.rows ?? []).map((r) => ({
    date: r.Date?.text ?? "",
    runUrl: r.Run?.url ?? "",
    run: r.Run?.text ?? "",
    status: r.Status?.text ?? "",
    summary: r.Summary?.text ?? "",
    job: jobView(jobs[`test:${r.Run?.url}`]),
  }));

  const humanPrs = section("Open PRs")?.subsections.find((s) => s.title === "Human PRs");
  const duties = (section("Manual duties")?.bullets ?? []).map((text, i) => ({ index: String(i), text, done: Boolean(oncall.duties[week]?.[String(i)]) }));

  return {
    status: oncallStatus(oncall, now),
    hours: `${ONCALL.startHour}:00–${ONCALL.endHour}:00`,
    thisWeek: oncall.weeks.includes(week),
    week,
    covers: oncall.covers.filter((c) => new Date(c.until) > now),
    helpLastPoll: oncall.help.lastPoll ?? null,
    helpError: oncall.help.error ?? null,
    dashboard: oncall.dashboard ?? null,
    startHere: section("Start here")?.summary ?? null,
    resolvedSincePublished: resolvedSincePublished(),
    help,
    issues,
    botPrs,
    security,
    tests,
    humanPrsSummary: humanPrs?.summary ?? null,
    duties,
    weekly: jobView(jobs[`weekly:${week}`]),
  };
}
