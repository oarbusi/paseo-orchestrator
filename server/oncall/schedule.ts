import { ONCALL } from "../config";
import type { OncallState } from "../state";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Monday of the week containing `d`, as YYYY-MM-DD in local time. */
export function mondayOf(d: Date): string {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const offset = (copy.getDay() + 6) % 7; // Monday = 0
  copy.setDate(copy.getDate() - offset);
  return `${copy.getFullYear()}-${pad(copy.getMonth() + 1)}-${pad(copy.getDate())}`;
}

export function withinWorkingHours(d: Date): boolean {
  const day = d.getDay();
  if (day === 0 || day === 6) return false;
  const hour = d.getHours() + d.getMinutes() / 60;
  return hour >= ONCALL.startHour && hour < ONCALL.endHour;
}

/** End of today's working hours (local). */
export function endOfWorkday(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), ONCALL.endHour, 0, 0);
}

export function startOfWorkday(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), ONCALL.startHour, 0, 0);
}

export type OncallStatus = "on-call" | "covering" | "week-off-hours" | "off";

/** On call now: an on-call week during working hours, or inside a cover window. */
export function oncallStatus(state: OncallState, now = new Date()): OncallStatus {
  if (state.covers.some((c) => new Date(c.from) <= now && now < new Date(c.until))) return "covering";
  const thisWeek = state.weeks.includes(mondayOf(now));
  if (thisWeek && withinWorkingHours(now)) return "on-call";
  return thisWeek ? "week-off-hours" : "off";
}

export function isActive(status: OncallStatus): boolean {
  return status === "on-call" || status === "covering";
}
