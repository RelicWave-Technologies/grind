import { dayCredit, isLate } from '@grind/core';
import {
  addDays,
  EARLY_LOGOUT_FULL_DAY_MINUTES,
  EARLY_LOGOUT_HALF_DAY_MINUTES,
  roundToHalfDay,
  type AttendanceRuleMode,
  type AttendanceRuleTag,
  type AttendanceRuleVerdict,
  type DayStatus,
} from '@grind/types';
import type { MonthPerformanceCode } from '../reports/monthPerformance';

/**
 * The attendance rules — whether a working day fell short, and by how much.
 *
 * Four company rules, applied to every working day from the date the leave
 * policy switches them on:
 *
 *   1. An approved half-day leave whose working half is under the half-day
 *      minimum (3 h 30 by default) is a full-day leave.
 *   2. A full working day under the full-day minimum (7 h by default) is a half day —
 *      and under the half-day minimum too, a full leave. Otherwise taking a
 *      half-day leave would cost more than taking nothing and working an hour.
 *   3. Working from home without an approved WFH request is leave.
 *   4. Absent without an approved leave application is leave without approval.
 *   5. Punching in at the door after the shift start plus the grace period is
 *      a late arrival — on a first-half leave day, after the afternoon time
 *      (14:00 by default), no grace. A few a month are allowed; each one after
 *      that is half a day of leave. A day another rule already charged (a short
 *      day, say) is that rule's one cut, and is not counted as a late arrival
 *      at all — it does not use up one of the free ones either.
 *   2a. An approved early log-out (Lark's "Early Log-Out Request") judges its
 *      day on lower minimums: `EARLY_LOGOUT_FULL_DAY_MINUTES` (6 h) is a full
 *      day and `EARLY_LOGOUT_HALF_DAY_MINUTES` (3 h) a half day — or the
 *      policy's own, where those are lower still.
 *   6. Sandwich: a weekly off or a holiday — or a run of them — between two
 *      normal working days that the person was away for in full (leave of any
 *      kind, or a rule that made the whole day leave) is leave too, a day for
 *      each day off in the run. Saturday leave + Sunday off + Monday leave makes
 *      the Sunday leave; Friday leave + Saturday and Sunday off + Monday leave
 *      makes both. A run longer than `SANDWICH_MAX_OFF_RUN` days is never
 *      charged.
 *
 * A verdict is a number of days of leave, never a new kind of day. Whether that
 * leave is paid is the balance's answer, decided by the same funding walk that
 * decides it for leave filed in Lark, so a rule cannot hand out pay a balance
 * does not hold and the paid / unpaid totals keep adding up.
 *
 * "Worked" is Timo's tracked time — work, meetings and approved manual time —
 * the same figure the report prints as Total Working Hours. A day is "worked
 * from home" when time was tracked and the punch record has no entry for it,
 * on a date the punch import covers at all: a missed import must not turn the
 * whole company into unapproved home workers.
 *
 * Pure. Everything a verdict depends on is handed in.
 */

export interface AttendanceRulePolicy {
  /** First YYYY-MM-DD judged. null = rules off. */
  from: string | null;
  fullDayMinMinutes: number;
  halfDayMinMinutes: number;
  wfhRequiresApproval: boolean;
}

export interface AttendanceDayFacts {
  /** YYYY-MM-DD. */
  date: string;
  /** Today in the workspace timezone. Today and later are not judged yet. */
  today: string;
  status: DayStatus | null;
  /** Tracked minutes for the day. */
  trackedMinutes: number;
  /** A punch in or out was recorded for this person-day. */
  punched: boolean;
  /** The punch import has rows for this date at all. */
  punchCoverage: boolean;
  /** An approved WFH request covers this date. */
  wfhApproved: boolean;
  /** An approved early log-out request covers this date. */
  earlyLogoutApproved?: boolean;
  /** A pending or rejected leave request covers this date. */
  leaveApplied: boolean;
  /** How the rules treat this person. Absent = STANDARD. */
  mode?: AttendanceRuleMode;
}

/** What one person-day comes to under the rules, or null when nothing is charged. */
export function judgeDay(
  policy: AttendanceRulePolicy,
  facts: AttendanceDayFacts,
): AttendanceRuleVerdict | null {
  if (!policy.from || facts.date < policy.from) return null;
  if (facts.mode === 'EXEMPT') return null;
  // A day still in progress cannot have fallen short of anything.
  if (facts.date >= facts.today) return null;

  const status = facts.status;
  // Holidays, weekly offs, days with no shift and full-day leave expect no
  // work, so there is nothing to fall short of.
  if (!status || (status.kind !== 'WORKING' && status.kind !== 'PAID_LEAVE' && status.kind !== 'UNPAID_LEAVE')) {
    return null;
  }
  const expected = status.expectedFraction;
  if (expected <= 0) return null;

  const minutes = Math.max(0, facts.trackedMinutes);
  // The minimums this day is judged on: the policy's, or — leaving early with
  // an approved request — the early log-out ones where those are lower.
  const fullDayMinMinutes = facts.earlyLogoutApproved
    ? Math.min(policy.fullDayMinMinutes, EARLY_LOGOUT_FULL_DAY_MINUTES)
    : policy.fullDayMinMinutes;
  const halfDayMinMinutes = facts.earlyLogoutApproved
    ? Math.min(policy.halfDayMinMinutes, EARLY_LOGOUT_HALF_DAY_MINUTES)
    : policy.halfDayMinMinutes;
  const verdict = (tag: AttendanceRuleTag, penaltyDays: number): AttendanceRuleVerdict => ({
    tag,
    penaltyDays: roundToHalfDay(penaltyDays),
  });

  // The working half of an approved half-day leave.
  if (expected < 1) {
    const half = dayCredit(minutes, { fullDayMinutes: fullDayMinMinutes, halfDayMinutes: halfDayMinMinutes });
    return half !== 'NONE' ? null : { ...verdict('HALF_DAY_SHORT', expected), minMinutes: halfDayMinMinutes };
  }

  // Nobody at the door and nothing tracked: away, and the only question is
  // whether an application exists that simply was not approved.
  if (minutes === 0 && !facts.punched) {
    return verdict(facts.leaveApplied ? 'LEAVE_NOT_APPROVED' : 'NO_APPLICATION', expected);
  }

  // Somebody remote by arrangement has no punch to miss.
  const remote = facts.mode !== 'REMOTE' && facts.punchCoverage && !facts.punched && minutes > 0;
  if (remote && policy.wfhRequiresApproval && !facts.wfhApproved) {
    return verdict('WFH_UNAPPROVED', expected);
  }

  // The minimums in force on this date (the caller resolves them from the
  // policy's history) — the one definition in @grind/core. Exactly the minimum
  // is enough: only less falls short.
  const credit = dayCredit(minutes, {
    fullDayMinutes: fullDayMinMinutes,
    halfDayMinutes: halfDayMinMinutes,
  });
  if (credit === 'FULL') return null;
  if (credit === 'HALF') return { ...verdict('SHORT_DAY', 0.5), minMinutes: fullDayMinMinutes };
  return { ...verdict('UNDER_MIN', 1), minMinutes: halfDayMinMinutes };
}

/** A correction's code, as far as the sandwich rule cares. */
export type SandwichOverrideCode = 'P' | 'A' | 'HALF_LEAVE' | 'FULL_LEAVE' | 'PL_HD' | 'LWP_HD' | 'PL' | 'LWP' | 'HD';

/** A correction that says the person was away all day. */
const AWAY_ALL_DAY_OVERRIDES = new Set<SandwichOverrideCode>(['A', 'FULL_LEAVE', 'PL', 'LWP']);

/** What the sandwich rule needs to know about a working day either side of the days off. */
export interface SandwichSideDay {
  status: DayStatus | null;
  /** That day's own rule verdict (late rule aside). */
  verdict: AttendanceRuleVerdict | null;
  /** A manager's correction for that day, which answers for it. */
  override: SandwichOverrideCode | null;
}

/** The longest run of days off the sandwich rule looks across. */
export const SANDWICH_MAX_OFF_RUN = 9;

/** A day the sandwich rule can turn into leave: a weekly off or a holiday. */
export function isSandwichOffDay(status: DayStatus | null): boolean {
  return status?.kind === 'WEEKLY_OFF' || status?.kind === 'HOLIDAY';
}

/**
 * The days either side of the run of days off that `date` belongs to: the last
 * day before it and the first day after it that is not a day off. null on a
 * side whose run goes on past `SANDWICH_MAX_OFF_RUN` days.
 */
export function sandwichSides(
  date: string,
  statusOn: (date: string) => DayStatus | null,
): { before: string; after: string } | null {
  const walk = (step: 1 | -1): string | null => {
    let day = date;
    // `date` itself is one of the run; at most MAX - 1 more off days on this side.
    for (let i = 0; i < SANDWICH_MAX_OFF_RUN; i++) {
      day = addDays(day, step);
      if (!isSandwichOffDay(statusOn(day))) return day;
    }
    return null;
  };
  const before = walk(-1);
  const after = walk(1);
  if (!before || !after) return null;
  // The whole run, both ends counted, is what the limit is about.
  if (dayDiff(before, after) - 1 > SANDWICH_MAX_OFF_RUN) return null;
  return { before, after };
}

function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Was the person away for the whole of a normal working day? Only a working
 * day counts — the days either side of a run of days off are working days by
 * construction, but a day with no shift is not — and away means a full day of
 * leave of any kind, approved or charged by a rule. A half day, or any part of
 * the day worked and counted, is not away.
 */
export function awayAllWorkingDay(day: SandwichSideDay): boolean {
  const status = day.status;
  if (!status || (status.kind !== 'WORKING' && status.kind !== 'PAID_LEAVE' && status.kind !== 'UNPAID_LEAVE')) {
    return false;
  }
  if (day.override) return AWAY_ALL_DAY_OVERRIDES.has(day.override);
  const away = roundToHalfDay(1 - status.expectedFraction) + (day.verdict?.penaltyDays ?? 0);
  return away >= 1;
}

/**
 * The sandwich rule's verdict for a weekly off or a holiday, or null.
 *
 * Charged only once the working day after the run is over — until then that
 * day's own verdict is not settled — and only when the working day before it
 * is on or after the date the policy switched the rule on.
 */
export function judgeSandwich(input: {
  /** YYYY-MM-DD of the day off. */
  date: string;
  today: string;
  /** The rules' own start, or null when they are off. */
  rulesFrom: string | null;
  /** The sandwich rule's start, or null when it is off. */
  sandwichFrom: string | null;
  mode?: AttendanceRuleMode;
  status: DayStatus | null;
  /** The working days either side of the run of days off; null past the limit. */
  before: (SandwichSideDay & { date: string }) | null;
  after: (SandwichSideDay & { date: string }) | null;
}): AttendanceRuleVerdict | null {
  if (!input.rulesFrom || !input.sandwichFrom) return null;
  if (input.mode === 'EXEMPT') return null;
  if (!isSandwichOffDay(input.status)) return null;
  if (!input.before || !input.after) return null;
  if (input.before.date < input.rulesFrom || input.before.date < input.sandwichFrom) return null;
  if (input.after.date >= input.today) return null;
  if (!awayAllWorkingDay(input.before) || !awayAllWorkingDay(input.after)) return null;
  return { tag: 'SANDWICH', penaltyDays: 1 };
}

/**
 * Was this arrival late, for the rules' count?
 *
 * The one company definition from `@grind/core`: the door punch-in after the
 * start of the shift assigned for that date plus the policy grace; on a
 * first-half leave day, after the policy's afternoon time with no grace. Never
 * without a punch-in, never on a holiday, a weekly off, full-day or
 * second-half leave, and only for a STANDARD person — REMOTE and EXEMPT people
 * are never counted late. Nor on an approved WFH day: the person was not
 * expected at the door, so a punch that day (dropping by in the evening) is
 * not an arrival.
 */
export function isLateArrival(input: {
  status: DayStatus | null;
  mode: AttendanceRuleMode;
  /** An approved WFH request covers this date. */
  wfhApproved?: boolean;
  /** The door punch-in as an instant (see `punchInMs`). */
  punchInMs: number | null;
  shiftStartMs: number | null;
  graceMinutes: number;
  /** First-half leave day: late after this instant (the policy's afternoon time), no grace. */
  halfDayLateAfterMs: number | null;
}): boolean {
  if (input.wfhApproved) return false;
  return isLate({
    punchInMs: input.punchInMs,
    shiftStartMs: input.shiftStartMs,
    graceMinutes: input.graceMinutes,
    halfDayLateAfterMs: input.halfDayLateAfterMs,
    status: input.status,
    mode: input.mode,
  });
}

/**
 * The verdict for a day once late arrivals are counted. Another rule's verdict
 * stands on its own — one cut a day; the late count skips such a day, so it
 * normally has no ordinal here. Otherwise the Nth late arrival of the month
 * costs half a day once N is past the allowance.
 */
export function withLateRule(
  base: AttendanceRuleVerdict | null,
  lateOrdinal: number | null,
  allowedPerMonth: number,
): AttendanceRuleVerdict | null {
  if (base) return base;
  if (lateOrdinal !== null && lateOrdinal > allowedPerMonth) return { tag: 'LATE', penaltyDays: 0.5 };
  return null;
}

/**
 * The status code for a day a rule charged.
 *
 * The day is away for whatever leave was approved plus whatever the rule added,
 * and the balance pays for as much of the chargeable part as it reaches.
 * `fundedDays` is the calendar's answer for how much of the day's cost a
 * balance covered, undefined when it covered all of it.
 */
export function ruleCode(
  status: DayStatus,
  verdict: AttendanceRuleVerdict,
  fundedDays: number | undefined,
): MonthPerformanceCode {
  const approvedAway = roundToHalfDay(1 - status.expectedFraction);
  const away = Math.min(1, roundToHalfDay(approvedAway + verdict.penaltyDays));
  // Unpaid leave costs a balance nothing; paid leave and every rule day do.
  const cost = roundToHalfDay((status.kind === 'PAID_LEAVE' ? approvedAway : 0) + verdict.penaltyDays);
  const paid = Math.min(away, fundedDays ?? cost);

  if (away >= 1) {
    if (paid >= 1) return 'PL';
    return paid > 0 ? 'PL_HD/LWP_HD' : 'LWP';
  }
  return paid > 0 ? 'PL_HD' : 'LWP_HD';
}
