import {
  displayDayCode,
  attendanceOverrideShape,
  type DisplayDayCode,
  type AttendanceOverrideCode,
  type AttendanceRuleVerdict,
  type DayStatus,
  type MonthSheetResponse,
  type Role,
} from '@grind/types';
import type { PunchLookup } from '../attendance/punches';
import type { LeaveAccount } from '../leave/leaveFunding';
import { ruleCode } from '../attendance/rules';
import { weekdayForDate } from '../leave';

/**
 * Month performance — one month of attendance per person, laid out the way the
 * attendance machine lays it out: days across the top, and one block per person
 * carrying punch in, punch out, worked hours and a status code.
 *
 * ## Three sources
 *
 * **Timo's tracked time** decides whether a day counts as worked — it is the
 * measure of work actually done, rather than of time spent between two badge
 * readings. **The Working Calendar**, fed by the Lark leave integration, says
 * whether the person was meant to be there at all: holiday, weekly off,
 * approved leave. **The punch record** (`AttendancePunch`) supplies the office
 * in and office out times, which are shown as recorded and never inferred.
 *
 * Punch and tracked time sit side by side on purpose. Where they disagree —
 * badged in at 09:55, tracked two hours — the row shows both and the reader can
 * see the gap rather than having it silently resolved.
 *
 * Nothing upgrades a day: no monthly guarantee that lifts every eligible day
 * once the month total clears a floor, no carry allocator moving surplus time
 * between days. Either would make an attendance record untrue. Every day here
 * is judged on its own tracked time and nothing else.
 *
 * ## How a day is judged
 *
 * A human's correction first, then leave, then hours. There is no threshold.
 *
 * A manager or admin can say what a day WAS, and that wins outright — the two
 * computed sources are both capable of being wrong about a real day, and a
 * person who was there is the better authority. The override never touches the
 * hours: those keep reporting what Timo tracked, so "the manager says present"
 * and "the machine recorded 5:37" stay two separate, visible facts.
 *
 *     HL / WO / PL / LWP        whatever the calendar recorded, even when the
 *     PL_HD / LWP_HD            person worked that day anyway
 *     P                         any tracked time at all
 *     A                         a working day with none
 *
 * Until the attendance rules are switched on there is no minimum: the status
 * answers "did they work", the hours answer "how much". From the date the
 * leave policy names, the company's rules apply instead (see
 * `attendance/rules.ts`) — a day short of the minimums, worked from home
 * without approval or missed without an approved application is leave, paid or
 * unpaid by the balance like any other, and the day's `rule` says which rule
 * made it so. The hours still print exactly what was tracked.
 */

/**
 * What a single day reads as.
 *
 * The half-day and unpaid splits are ones the machine does not make — it has no
 * half day, and shows every absence as one code — but the Lark leave data knows
 * which leave was a half day, and the ledger knows which days a balance paid
 * for. Discarding either would be a loss.
 *
 * A half day carries the same paid/unpaid answer a full day carries, which is
 * why there is no bare `HD`: a half day taken with nothing left in the balance
 * used to read exactly like one taken with a balance behind it, so the only
 * days the report could not account for were the ones it rendered as identical.
 *
 * `PL` rather than `LV` for paid leave: PL is what everybody here already reads
 * on a leave form, and a report is not the place to teach a new abbreviation.
 */
export type MonthPerformanceCode =
  /** Present — any tracked time on the day. */
  | 'P'
  /** Half day of paid leave — a balance covered it. Never inferred from hours. */
  | 'PL_HD'
  /** Half day of leave the balance did not cover. */
  | 'LWP_HD'
  /** A full day the balance reached halfway: half of it paid, half of it not. */
  | 'PL_HD/LWP_HD'
  /** Absent — a working day with no tracked time at all. */
  | 'A'
  /** Weekly off — the assigned shift has this weekday off. */
  | 'WO'
  /** Company holiday. */
  | 'HL'
  /** Approved paid leave, full day. */
  | 'PL'
  /** Approved unpaid leave, full day. */
  | 'LWP'
  /** No shift assignment covers this date, and nothing tracked either. */
  | '--';

interface RuleSettings {
  fullDay: number;
  halfDay: number;
  lateAllowed: number;
  lateGrace: number;
  /**
   * The minimums changed during this month: days before `from` were judged on
   * `fullDay` / `halfDay` here, days from it on the numbers above.
   */
  minimumsChange?: { from: string; fullDay: number; halfDay: number };
  /** The sandwich rule judges this month's weekly offs and holidays from this date, when on. */
  sandwichFrom?: string | null;
}

export interface MonthPerformanceUser {
  id: string;
  name: string;
  email: string;
  /** Team name — the report's "Dept. Name". */
  teamName: string | null;
  /** Employer (EMIAC, MACOBS) — the report's "CompName" when set. */
  unitName?: string | null;
  /**
   * YYYY-MM-DD the person started: their joining date, else the day their
   * account was made — the same start the leave balance accrues from. Days
   * before it are not paid. Absent = counted from the 1st.
   */
  startDate?: string | null;
  /**
   * YYYY-MM-DD of the last day they belonged here — the day they were
   * suspended. Days after it are not paid. Absent = still here.
   */
  endDate?: string | null;
}

export interface MonthPerformanceDay {
  /** YYYY-MM-DD in the workspace timezone. */
  date: string;
  /** 1-31, the column this day occupies. */
  dayOfMonth: number;
  /** 'Sat', 'Sun', … — the second header row of the grid. */
  weekday: string;
  /** Minutes since local midnight from the punch record, null when unrecorded. */
  punchInMinute: number | null;
  punchOutMinute: number | null;
  /** Tracked minutes for the day — work, meetings and approved manual time. */
  workMinutes: number;
  code: MonthPerformanceCode;
  /** 'Diwali', 'Paid leave' — whatever the calendar called it. */
  label: string | null;
  /**
   * Set when a human corrected this day. `stale` means the computed answer has
   * changed since the correction was made, so the two now disagree about a day
   * they once agreed on.
   */
  override: { code: AttendanceOverrideCode; stale: boolean; reason?: string } | null;
  /** What the day reads as with nobody's correction. */
  computedCode: MonthPerformanceCode;
  /** The attendance rule that charged this day, when one did. */
  rule: AttendanceRuleVerdict | null;
  /** The month's Nth late arrival, when this day was one. */
  late: number | null;
  /** An approved early log-out covers the day (judged on the lower minimums). */
  earlyLogout: boolean;
  /** Approved manual minutes inside `workMinutes`. */
  manualMinutes: number;
  /**
   * Days of this date's leave the balance paid for, from the leave account's
   * own walk — 0 when it paid nothing. Absent when the report was built
   * without an account, and the cell's code is all there is to go on.
   */
  paidLeaveDays?: number;
}

export interface MonthPerformanceTotals {
  present: number;
  /** Half days a balance paid for. */
  paidHalfDay: number;
  /** Half days it did not. */
  unpaidHalfDay: number;
  /** Full days the balance reached halfway — half paid, half not. */
  splitLeave: number;
  weeklyOff: number;
  holiday: number;
  /** Paid leave days. */
  paidLeave: number;
  /** Unpaid leave days. */
  unpaidLeave: number;
  absent: number;
  /**
   * The absent days above that cost salary: a manager's "A", on or after the
   * date the attendance rules start. Before it, an absent day only says
   * nothing was tracked — the tracker was still being rolled out — and nobody
   * is cut for it. From it on, an absent day the rules judge is already leave
   * without approval (`unpaidLeave`); one they do not judge (an EXEMPT person)
   * is not a cut either, so only a correction lands here.
   */
  chargedAbsent: number;
  noShift: number;
  /** Sum of the WORK row. */
  workMinutes: number;
  /** Approved manual minutes inside `workMinutes`. */
  manualMinutes: number;
  /** Days each attendance rule charged, by rule. */
  shortDay: number;
  underMin: number;
  halfDayShort: number;
  wfhUnapproved: number;
  /** Absent with no approved application — pending and rejected included. */
  leaveWithoutApproval: number;
  /** Leave days the rules charged in total, on the 0.5 grid. */
  ruleDays: number;
  /** Late arrivals this month, charged or not. */
  lateDays: number;
}

export interface MonthPerformanceRow {
  user: MonthPerformanceUser;
  days: MonthPerformanceDay[];
  totals: MonthPerformanceTotals;
  /**
   * Paid-leave days left at the end of the month, or null when nobody asked.
   *
   * Sits beside the counts rather than inside them: every other number here is
   * days of this month, and this one is what the month left behind.
   */
  balanceDays: number | null;
  /**
   * The month's leave account — opening, earned, paid, closing — from the same
   * walk that decides which days were paid. null when nobody asked.
   */
  leaveAccount: LeaveAccount | null;
}

export interface MonthPerformanceReport {
  /** YYYY-MM. */
  month: string;
  /** 'August-2026' — how the grid header prints it. */
  monthLabel: string;
  tz: string;
  companyName: string;
  generatedAtMs: number;
  /** Every day of the month, in order. The column axis for every row. */
  dates: string[];
  rows: MonthPerformanceRow[];
  /**
   * First date the attendance rules judge, when they are on for any day of
   * this month. null keeps the report exactly as it was before the rules.
   */
  rulesFrom: string | null;
  /**
   * The rules' settings, for the sheet's Why row ("<7h") and its legend:
   * minimum minutes, free late arrivals a month, and the late grace.
   */
  ruleMinutes: RuleSettings | null;
  /**
   * Today in the workspace timezone when the report was built, or null. Days
   * after it have not happened, so they are not payable yet.
   */
  today: string | null;
}

export interface MonthPerformanceInput {
  month: string;
  tz: string;
  companyName: string;
  users: MonthPerformanceUser[];
  /** The Working Calendar's answer for a person-day. null = it has none. */
  dayStatusFor: (userId: string, date: string) => DayStatus | null;
  /** Counted milliseconds for this person on this date (work, meetings, approved manual). */
  trackedMsFor: (userId: string, date: string) => number;
  /** The approved manual part of `trackedMsFor`. Absent = none. */
  manualMsFor?: (userId: string, date: string) => number;
  punchFor: PunchLookup;
  /** A manager's or admin's correction for this person-day, if one exists. */
  overrideFor?: (userId: string, date: string) => DayOverride | null;
  /**
   * Paid-leave days this person had left at the end of the month, or undefined
   * when the caller did not ask the ledger.
   *
   * At the end, not today: a month's report has to keep saying the same thing
   * next week, and a balance read at render time would drift away from the days
   * printed beside it.
   */
  balanceFor?: (userId: string) => number | undefined;
  /** The month's leave account per person. */
  leaveAccountFor?: (userId: string) => LeaveAccount | undefined;
  /** The attendance rules' verdict for a person-day, null when nothing is charged. */
  ruleFor?: (
    userId: string,
    date: string,
    status: DayStatus | null,
    trackedMinutes: number,
    minutesOn?: (date: string) => number,
  ) => AttendanceRuleVerdict | null;
  /** How much of a day's cost a balance covered, undefined when it covered all. */
  fundedDaysFor?: (userId: string, date: string) => number | undefined;
  /** The month's Nth late arrival on this day, null when on time. */
  lateOrdinalFor?: (userId: string, date: string) => number | null;
  /** An approved early log-out covers this person-day. */
  earlyLogoutFor?: (userId: string, date: string) => boolean;
  /** See `MonthPerformanceReport.rulesFrom`. */
  rulesFrom?: string | null;
  /** See `MonthPerformanceReport.ruleMinutes`. */
  ruleMinutes?: RuleSettings | null;
  /**
   * Today, YYYY-MM-DD in the workspace timezone. A working day from today on
   * with nothing tracked has not happened yet, so it reads `--`, not absent.
   */
  today?: string;
  generatedAtMs: number;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

const WEEKDAY_LABEL: Record<string, string> = {
  sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat',
};

/** 'August-2026' from '2026-08'. */
function monthLabelOf(month: string): string {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
  const name = MONTH_NAMES[(m ?? 1) - 1];
  return name && y ? `${name}-${y}` : month;
}

/**
 * Every date in a YYYY-MM month, in order. Derived from the month rather than
 * from whichever days happen to have data, so an empty report still knows its
 * own column axis.
 */
export function monthDates(month: string): string[] {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
  if (!y || !m) return [];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const out: string[] = [];
  for (let d = 1; d <= last; d++) out.push(`${month}-${String(d).padStart(2, '0')}`);
  return out;
}

/**
 * Minutes since midnight as 'HH:MM', or the report's own dash for "not
 * recorded". The dash is deliberate: a missing punch is a fact, and printing
 * 00:00 for it would be a different, false fact.
 */
export function fmtClock(minute: number | null): string {
  if (minute === null) return '--:--';
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * A duration as 'HH:MM', counting hours past 24 rather than wrapping — a month
 * total of 146:20 is a number of hours, not a time of day.
 */
export function fmtMinutes(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** A human's correction to one day, if one was made. */
export interface DayOverride {
  code: AttendanceOverrideCode;
  /** What the report computed when the override was written. */
  computedCode: string | null;
  /** Why it was corrected, as the corrector wrote it. */
  reason?: string;
  /**
   * Days of this date's leave a balance covered, when it did not cover the
   * whole cost. Undefined means covered — or that nobody asked, which reads the
   * same and is the answer a caller without a ledger should get.
   */
  fundedDays?: number;
}

/**
 * A hand-set correction as the report renders it.
 *
 * The correction says what shape the day was — present, absent, half a day
 * away, a whole day away. Whether the leave was paid is not its to say: that
 * is the balance's answer, and it arrives as `fundedDays` from the same walk
 * that decides it for leave filed in Lark. So a manager cannot hand out paid
 * leave the ledger will not back, and does not have to guess at a balance to
 * record what they saw.
 *
 * Retired spellings are read as the shape they described rather than rewritten
 * in the database: an untouched row keeps saying what its author chose, and
 * only the rendering moves on.
 */
export function overrideCode(override: DayOverride): MonthPerformanceCode {
  const funded = override.fundedDays;
  switch (attendanceOverrideShape(override.code)) {
    case 'P': return 'P';
    case 'A': return 'A';
    // A half day costs half a day, so a balance either covered it or covered
    // none of it. There is no third answer to draw.
    case 'HALF_LEAVE': return funded == null ? 'PL_HD' : 'LWP_HD';
    case 'FULL_LEAVE':
      if (funded == null) return 'PL';
      return funded > 0 ? 'PL_HD/LWP_HD' : 'LWP';
  }
}

/**
 * What the day would read without anybody's correction.
 *
 * Kept separate so an override can be compared against it: the code recorded
 * when the override was written is checked against this on every render, and a
 * day whose ground has moved since is flagged rather than silently disagreeing
 * with the calendar.
 */
function computedCodeForDay(
  status: DayStatus | null,
  trackedMinutes: number,
): MonthPerformanceCode {
  switch (status?.kind) {
    case 'HOLIDAY': return 'HL';
    case 'WEEKLY_OFF': return 'WO';
    case 'PAID_LEAVE': {
      if (status.expectedFraction > 0) return 'PL_HD';
      // A full day the balance only reached halfway. `fundedDays` is absent
      // when nobody asked the ledger, and the day is simply paid then.
      const funded = status.fundedDays;
      return funded != null && funded < 1 ? 'PL_HD/LWP_HD' : 'PL';
    }
    case 'UNPAID_LEAVE': return status.expectedFraction > 0 ? 'LWP_HD' : 'LWP';
    default: break;
  }
  if (trackedMinutes > 0) return 'P';
  // Nothing tracked and no shift assignment: we cannot call somebody absent
  // from a day we never said they had to be there for.
  if (trackedMinutes === 0 && (!status || status.kind === 'NO_SHIFT')) return '--';
  return 'A';
}

/**
 * The computed code once the attendance rules have had their say. A day no rule
 * charged reads exactly as it did before the rules existed.
 */
export function computedCodeWithRule(
  status: DayStatus | null,
  trackedMinutes: number,
  rule: AttendanceRuleVerdict | null,
  fundedDays: number | undefined,
): MonthPerformanceCode {
  if (rule && status) return ruleCode(status, rule, fundedDays);
  return computedCodeForDay(status, trackedMinutes);
}

function emptyTotals(): MonthPerformanceTotals {
  return {
    present: 0, paidHalfDay: 0, unpaidHalfDay: 0, splitLeave: 0,
    weeklyOff: 0, holiday: 0, paidLeave: 0,
    unpaidLeave: 0, absent: 0, chargedAbsent: 0, noShift: 0, workMinutes: 0, manualMinutes: 0,
    shortDay: 0, underMin: 0, halfDayShort: 0, wfhUnapproved: 0,
    leaveWithoutApproval: 0, ruleDays: 0, lateDays: 0,
  };
}

function countRuleInto(totals: MonthPerformanceTotals, rule: AttendanceRuleVerdict): void {
  switch (rule.tag) {
    case 'SHORT_DAY': totals.shortDay += 1; break;
    case 'UNDER_MIN': totals.underMin += 1; break;
    case 'HALF_DAY_SHORT': totals.halfDayShort += 1; break;
    case 'WFH_UNAPPROVED': totals.wfhUnapproved += 1; break;
    case 'NO_APPLICATION':
    case 'LEAVE_NOT_APPROVED': totals.leaveWithoutApproval += 1; break;
  }
  totals.ruleDays += rule.penaltyDays;
}

function countInto(totals: MonthPerformanceTotals, code: MonthPerformanceCode): void {
  switch (code) {
    case 'P': totals.present += 1; break;
    case 'PL_HD': totals.paidHalfDay += 1; break;
    case 'LWP_HD': totals.unpaidHalfDay += 1; break;
    case 'PL_HD/LWP_HD': totals.splitLeave += 1; break;
    case 'WO': totals.weeklyOff += 1; break;
    case 'HL': totals.holiday += 1; break;
    case 'PL': totals.paidLeave += 1; break;
    case 'LWP': totals.unpaidLeave += 1; break;
    case 'A': totals.absent += 1; break;
    case '--': totals.noShift += 1; break;
  }
}

/**
 * Assemble the grid. Pure — the calendar and the punches are handed in as
 * lookups, which is what makes the whole layout testable without a database.
 */
export function buildMonthPerformance(input: MonthPerformanceInput): MonthPerformanceReport {
  const dates = monthDates(input.month);

  const rows: MonthPerformanceRow[] = input.users.map((user) => {
    const totals = emptyTotals();
    // Somebody with nothing earned and nothing taken still has an account:
    // zeros, not a blank.
    const leaveAccount = input.leaveAccountFor
      ? (input.leaveAccountFor(user.id) ?? { opening: 0, earned: 0, paid: 0, closing: 0, lines: [] })
      : null;
    const paidOn = new Map<string, number>();
    for (const line of leaveAccount?.lines ?? []) {
      if (line.kind === 'leave') paidOn.set(line.date, (paidOn.get(line.date) ?? 0) + (line.paid ?? 0));
    }
    // The month's hours are the sum of the time, rounded once. Adding up the
    // rounded days drifts from the team report by up to half a minute a day.
    let trackedMs = 0;
    let manualMs = 0;
    const days: MonthPerformanceDay[] = dates.map((date) => {
      const punch = input.punchFor(user.id, date);
      const status = input.dayStatusFor(user.id, date);
      const inMinute = punch?.inMinute ?? null;
      const outMinute = punch?.outMinute ?? null;
      const dayMs = Math.max(0, input.trackedMsFor(user.id, date));
      const workMinutes = Math.round(dayMs / 60_000);
      const dayManualMs = Math.max(0, input.manualMsFor?.(user.id, date) ?? 0);
      const override = input.overrideFor?.(user.id, date) ?? null;
      // Judged even under a correction, so the correction can be flagged when
      // the computed answer moves — but a corrected day is charged nothing by a
      // rule, because the person who corrected it is the better authority.
      const verdict = input.ruleFor?.(
        user.id,
        date,
        status,
        workMinutes,
        (other) => Math.round(Math.max(0, input.trackedMsFor(user.id, other)) / 60_000),
      ) ?? null;
      let computed = computedCodeWithRule(status, workMinutes, verdict, input.fundedDaysFor?.(user.id, date));
      if (computed === 'A' && input.today && date >= input.today) computed = '--';
      const code = override ? overrideCode(override) : computed;
      const rule = override ? null : verdict;

      // A correction answers for the whole day, lateness included.
      const late = override ? null : (input.lateOrdinalFor?.(user.id, date) ?? null);

      countInto(totals, code);
      if (override && code === 'A' && input.rulesFrom && date >= input.rulesFrom) totals.chargedAbsent += 1;
      if (rule) countRuleInto(totals, rule);
      if (late !== null) totals.lateDays += 1;
      trackedMs += dayMs;
      manualMs += dayManualMs;

      return {
        date,
        dayOfMonth: Number.parseInt(date.slice(8, 10), 10),
        weekday: WEEKDAY_LABEL[weekdayForDate(date)] ?? '',
        punchInMinute: inMinute,
        punchOutMinute: outMinute,
        workMinutes,
        code,
        label: status?.label ?? null,
        override: override
          ? {
            code: override.code,
            stale: override.computedCode !== null && override.computedCode !== computed,
            ...(override.reason ? { reason: override.reason } : {}),
          }
          : null,
        computedCode: computed,
        rule,
        late,
        earlyLogout: input.earlyLogoutFor?.(user.id, date) ?? false,
        manualMinutes: Math.round(dayManualMs / 60_000),
        ...(leaveAccount ? { paidLeaveDays: paidOn.get(date) ?? 0 } : {}),
      };
    });
    totals.workMinutes = Math.round(trackedMs / 60_000);
    totals.manualMinutes = Math.round(manualMs / 60_000);
    return {
      user,
      days,
      totals,
      balanceDays: input.balanceFor?.(user.id) ?? null,
      leaveAccount,
    };
  });

  return {
    month: input.month,
    monthLabel: monthLabelOf(input.month),
    tz: input.tz,
    companyName: input.companyName,
    generatedAtMs: input.generatedAtMs,
    dates,
    rows,
    rulesFrom: input.rulesFrom ?? null,
    ruleMinutes: input.ruleMinutes ?? null,
    today: input.today ?? null,
  };
}

// ---------------------------------------------------------------------------
// The sheet's vocabulary
// ---------------------------------------------------------------------------

/** What a day reads as on the exported sheet — see `displayDayCode`. */
export type SheetCode = DisplayDayCode;

export function sheetCode(day: Pick<MonthPerformanceDay, 'code' | 'rule'>): SheetCode {
  return displayDayCode(day.code, day.rule?.tag);
}

/** "7h", "3.5h" — a minimum as people say it. */
function hoursWord(minutes: number): string {
  const h = minutes / 60;
  return `${Number.isInteger(h) ? h : Number(h.toFixed(1))}h`;
}

/**
 * Why a rule made the day leave, in two or three plain words. Empty when no
 * rule did. The thresholds come from the policy, so the words stay true when
 * the minimums change.
 */
export function sheetWhy(
  report: Pick<MonthPerformanceReport, 'ruleMinutes'>,
  day: Pick<MonthPerformanceDay, 'rule'> & { late?: number | null; earlyLogout?: boolean },
): string {
  // A late arrival is worth showing even when it costs nothing yet: "late 3"
  // tells the reader how close the month is to the 5th. A day another rule
  // already cut is not counted as late (one cut a day), so it shows only that
  // rule's reason.
  // An approved early log-out is said too, so a full day on fewer hours (or
  // "<6h" instead of "<8h") explains itself.
  const late = day.late ? `late ${day.late}` : '';
  const reason = day.rule && day.rule.tag !== 'LATE' ? ruleReason(report, day.rule) : '';
  const early = day.earlyLogout ? 'early out' : '';
  return [reason, late, early].filter(Boolean).join(' · ');
}

function ruleReason(
  report: Pick<MonthPerformanceReport, 'ruleMinutes'>,
  rule: Pick<AttendanceRuleVerdict, 'tag' | 'minMinutes'>,
): string {
  const m = report.ruleMinutes ?? { fullDay: 420, halfDay: 210, lateAllowed: 4, lateGrace: 30 };
  // The minimum the day itself was judged on: the minimums change over time,
  // and a day from before a change keeps the number it fell short of.
  switch (rule.tag) {
    case 'SHORT_DAY': return `<${hoursWord(rule.minMinutes ?? m.fullDay)}`;
    case 'UNDER_MIN':
    case 'HALF_DAY_SHORT': return `<${hoursWord(rule.minMinutes ?? m.halfDay)}`;
    case 'WFH_UNAPPROVED': return 'WFH';
    case 'NO_APPLICATION': return 'no leave';
    case 'LEAVE_NOT_APPROVED': return 'unapproved';
    case 'SANDWICH': return 'sandwich';
    default: return '';
  }
}

/**
 * Days of salary the month costs: unpaid leave, absent days the rules cover
 * (a manager's "A" — LWA on the sheet), and half of every half day the
 * balance did not pay for.
 */
export function salaryCutDays(totals: MonthPerformanceTotals): number {
  return totals.unpaidLeave + totals.chargedAbsent + 0.5 * (totals.unpaidHalfDay + totals.splitLeave);
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/** Quote a CSV cell if it contains a comma, quote, or newline. RFC 4180-ish. */
function csv(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The six rows that ARE the grid: the day axis, then office in, office out,
 * total working hours and status.
 *
 * The labels are spelled out rather than abbreviated. `IN` / `OUT` / `WORK`
 * were shorter and meant nothing to anybody reading the sheet for the first
 * time — and this sheet is read by people who did not build it.
 *
 * Shared by the CSV and the workbook, because this is where the two exports
 * disagreeing would actually matter. Each export writes its own caption above
 * these rows: a spreadsheet can merge cells to caption a block and a CSV
 * cannot, and forcing one layout to serve both makes both worse.
 *
 * Every row is `1 + dates.length` cells wide, label column first.
 */
export function monthPerformanceGridRows(
  report: MonthPerformanceReport,
  row: MonthPerformanceRow,
): string[][] {
  const byDate = new Map(row.days.map((d) => [d.date, d]));
  const cells = (pick: (d: MonthPerformanceDay | undefined) => string): string[] =>
    report.dates.map((date) => pick(byDate.get(date)));

  return [
    ['', ...report.dates.map((d) => String(Number.parseInt(d.slice(8, 10), 10)))],
    ['', ...cells((d) => d?.weekday ?? '')],
    ['Office In', ...cells((d) => fmtClock(d?.punchInMinute ?? null))],
    ['Office Out', ...cells((d) => fmtClock(d?.punchOutMinute ?? null))],
    ['Total Working Hours', ...cells((d) => fmtMinutes(d?.workMinutes ?? 0))],
    ['Status', ...cells((d) => (d ? sheetCode(d) : '--'))],
    // Why a rule made the day leave. Only once the rules are on, so a month
    // before them keeps the layout it always had.
    ...(report.rulesFrom ? [['Why', ...cells((d) => (d ? sheetWhy(report, d) : ''))]] : []),
  ];
}

/**
 * The summary counts as label/value pairs, in the order the report prints them.
 * One list, so the CSV row and the workbook caption cannot disagree about which
 * counts exist or what they are called.
 *
 * Six numbers, counted in the sheet's own vocabulary so they always match the
 * codes printed above them: the four kinds of working day, the salary cut, and
 * the balance. Holidays and weekly offs are left to the grid — nobody needs
 * them added up to decide anything.
 */
/**
 * How much of one day the sheet's PL and Leave counts add up.
 *
 * PL is the leave the balance paid for that day, read from the leave account,
 * so the PL count always equals the account's Paid Leave. The cell cannot say
 * it: a half day whose leave half was paid reads HD, an absence the balance
 * covered reads LWA, and a manager's half day on a weekly off reads HD though
 * a weekly off costs the balance nothing. Without an account, the code is read
 * instead (PL 1, ½PL and a paid half day ½).
 *
 * Leave counts the full days the balance did not pay for (L) and the unpaid
 * half of a ½PL day.
 */
export function dayLeaveShare(
  day: Pick<MonthPerformanceDay, 'code' | 'rule'> & { paidLeaveDays?: number },
): { pl: number; leave: number } {
  const code = sheetCode(day);
  const leave = code === 'L' ? 1 : code === '½PL' ? 0.5 : 0;
  if (day.paidLeaveDays !== undefined) return { pl: day.paidLeaveDays, leave };
  const pl = code === 'PL' ? 1 : code === '½PL' || day.code === 'PL_HD' ? 0.5 : 0;
  return { pl, leave };
}

/** The sheet's PL and Leave counts — see {@link dayLeaveShare}. */
export function leaveCounts(days: ReadonlyArray<Pick<MonthPerformanceDay, 'code' | 'rule' | 'paidLeaveDays'>>): { pl: number; leave: number } {
  let pl = 0;
  let leave = 0;
  for (const d of days) {
    const share = dayLeaveShare(d);
    pl += share.pl;
    leave += share.leave;
  }
  return { pl, leave };
}

export function monthPerformanceSummaryPairs(
  report: Pick<MonthPerformanceReport, 'dates'> & { today?: string | null },
  row: MonthPerformanceRow,
): Array<[string, string]> {
  const count = (code: SheetCode) => row.days.filter((d) => sheetCode(d) === code).length;
  const payable = payableDays(report, row);
  const of = payableBaseDays(report, row);
  const leave = leaveCounts(row.days);
  return [
    ['Present', String(count('P'))],
    ['Half Day', String(count('HD'))],
    ['PL', fmtDays(leave.pl)],
    ['Leave', fmtDays(leave.leave)],
    ['LWA', String(count('LWA'))],
    ['Late', String(row.totals.lateDays)],
    ['Avg Hours', fmtMinutes(averageWorkMinutes(report, row))],
    ['Manual Time', fmtMinutes(row.totals.manualMinutes)],
    // The one figure that decides pay: every day of the month, less the
    // leave the balance could not pay for.
    ['Payable Days', `${fmtDays(payable)} of ${of}`],
  ];
}

/**
 * How much of a day the average hours divide by, read from the code the sheet
 * prints — so a hand correction counts as corrected. Present 1, half day ½
 * (half-day leave and a half day a rule made alike), and nothing for a full
 * day of leave, a weekly off, a holiday or a day still to come.
 */
export function dayWeight(day: Pick<MonthPerformanceDay, 'date' | 'code' | 'rule'>, today: string | null): number {
  if (today && day.date > today) return 0;
  const code = sheetCode(day);
  return code === 'P' ? 1 : code === 'HD' ? 0.5 : 0;
}

/**
 * Average hours a day worked: every counted minute of the month — a Sunday or
 * a holiday worked included — over the days that were worked, a half day
 * counting half (see `dayWeight`).
 */
export function averageWorkMinutes(
  report: { today?: string | null },
  row: Pick<MonthPerformanceRow, 'days' | 'totals'>,
): number {
  const days = row.days.reduce((n, d) => n + dayWeight(d, report.today ?? null), 0);
  return days === 0 ? 0 : row.totals.workMinutes / days;
}

/**
 * Days of the month salary is paid for: every calendar day from the person's
 * start up to today — weekly offs, holidays and paid leave included — less the
 * salary cut. A month still running is paid only for the days it has had.
 */
export function payableDays(
  report: Pick<MonthPerformanceReport, 'dates'> & { today?: string | null },
  row: Pick<MonthPerformanceRow, 'totals' | 'user'>,
): number {
  return Math.max(0, payableBaseDays(report, row) - salaryCutDays(row.totals));
}

/**
 * Calendar days of the month from the person's start to their suspension, and
 * no later than today — a day that has not come yet is not paid for yet.
 */
function payableBaseDays(
  report: Pick<MonthPerformanceReport, 'dates'> & { today?: string | null },
  row: Pick<MonthPerformanceRow, 'user'>,
): number {
  const { startDate: start, endDate: end } = row.user;
  const today = report.today ?? null;
  return report.dates.filter((d) => (!start || d >= start) && (!end || d <= end) && (!today || d <= today)).length;
}

/** What the month added to the balance, by where it came from. */
export function earnedParts(account: Pick<LeaveAccount, 'lines'>): { monthly: number; birthday: number; other: number } {
  let monthly = 0;
  let birthday = 0;
  let other = 0;
  for (const line of account.lines) {
    if (line.kind !== 'credit') continue;
    if (line.label === 'Monthly leave') monthly += line.days;
    else if (line.label === 'Birthday leave') birthday += line.days;
    else other += line.days;
  }
  return { monthly, birthday, other };
}

/**
 * The month's leave account as one line: what the balance opened with, what
 * the month added, what it paid for, and what is left. The four add up —
 * Opening + Earned - Paid = Closing — and leave the balance could not pay for
 * is the Salary Cut beside them, never a negative balance.
 *
 * Falls back to the plain ledger balance for a caller that built the report
 * without the walk.
 */
export function monthPerformanceLeavePairs(row: MonthPerformanceRow): Array<[string, string]> {
  const a = row.leaveAccount;
  if (a) {
    const parts = earnedParts(a);
    return [
      ['Opening Balance', fmtDays(a.opening)],
      ['Monthly Leave', fmtDays(parts.monthly)],
      ['Birthday Leave', fmtDays(parts.birthday)],
      // Admin additions, removals and cancelled leave given back — only when
      // there were any, so the line stays short for nearly everyone.
      ...(parts.other !== 0 ? [['Adjusted', fmtDays(parts.other)] as [string, string]] : []),
      ['Paid Leave', fmtDays(a.paid)],
      ['Closing Balance', fmtDays(a.closing)],
    ];
  }
  return row.balanceDays === null ? [] : [['Leave Balance', fmtDays(row.balanceDays)]];
}

/** "2", "1.5", "-0.5" — halves kept, whole numbers left whole. */
function fmtDays(days: number): string {
  return Number.isInteger(days) ? String(days) : days.toFixed(1);
}

/** One person's eight CSV rows — two caption rows, then the grid. */
export function monthPerformanceBlock(
  report: MonthPerformanceReport,
  row: MonthPerformanceRow,
): string[][] {
  return [
    ['Dept. Name', row.user.teamName ?? '', '', 'CompName', row.user.unitName ?? report.companyName, '', 'Report Month', report.monthLabel],
    [
      'Email', row.user.email, '', 'Name', row.user.name, '',
      ...monthPerformanceSummaryPairs(report, row).flat(),
      ...monthPerformanceLeavePairs(row).flat(),
    ],
    ...monthPerformanceGridRows(report, row),
  ];
}

/**
 * The month sheet as the dashboard draws it — the workbook's grid, cell for
 * cell. Each value is the same string `monthPerformanceGridRows` prints, so the
 * screen, the CSV and the Excel can never read differently.
 */
export function monthSheetResponse(
  report: MonthPerformanceReport,
  roleOf: (userId: string) => Role,
  canEditOf: (userId: string) => boolean = () => false,
): MonthSheetResponse {
  const dates = report.dates.map((date) => ({
    date,
    day: Number.parseInt(date.slice(8, 10), 10),
    weekday: WEEKDAY_LABEL[weekdayForDate(date)] ?? '',
  }));
  return {
    month: report.month,
    monthLabel: report.monthLabel,
    companyName: report.companyName,
    tz: report.tz,
    rulesFrom: report.rulesFrom,
    dates,
    rows: report.rows.map((row) => {
      const byDate = new Map(row.days.map((d) => [d.date, d]));
      return {
        userId: row.user.id,
        name: row.user.name,
        email: row.user.email,
        role: roleOf(row.user.id),
        canEdit: canEditOf(row.user.id),
        teamName: row.user.teamName,
        unitName: row.user.unitName ?? null,
        counts: monthPerformanceSummaryPairs(report, row),
        leave: monthPerformanceLeavePairs(row),
        days: report.dates.map((date) => {
          const d = byDate.get(date);
          return {
            date,
            officeIn: fmtClock(d?.punchInMinute ?? null),
            officeOut: fmtClock(d?.punchOutMinute ?? null),
            work: fmtMinutes(d?.workMinutes ?? 0),
            workMinutes: d?.workMinutes ?? 0,
            code: d ? sheetCode(d) : '--',
            computed: d ? displayDayCode(d.computedCode, d.rule?.tag) : '--',
            why: d && report.rulesFrom ? sheetWhy(report, d) : '',
            late: !!d?.late,
            manualMinutes: d?.manualMinutes ?? 0,
            dayWeight: d ? dayWeight(d, report.today) : 0,
            pl: d ? dayLeaveShare(d).pl : 0,
            leave: d ? dayLeaveShare(d).leave : 0,
            label: d?.label ?? null,
            override: d?.override
              ? { code: attendanceOverrideShape(d.override.code), stale: d.override.stale, reason: d.override.reason ?? '' }
              : null,
          };
        }),
      };
    }),
  };
}

/**
 * The whole report as CSV — one block per person, stacked, with a blank line
 * between people so a reader can tell the blocks apart.
 */
export function formatMonthPerformanceCsv(report: MonthPerformanceReport): string {
  const lines: string[] = [];
  for (const row of report.rows) {
    for (const cells of monthPerformanceBlock(report, row)) {
      lines.push(cells.map(csv).join(','));
    }
    lines.push('');
  }
  return lines.join('\n');
}
