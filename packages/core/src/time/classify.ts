import { ATTENDANCE_RULE_DEFAULTS, type AttendanceRuleMode, type DayStatus, type ShiftStatus } from '@grind/types';

/**
 * The facts a day is judged on — late, full, half — with one definition each,
 * shared by the reports, the team rollups and the month report.
 *
 * **Late** is judged by the door: the punch-in recorded for that date, after
 * the shift start plus the company's grace. When Timo work started does not
 * matter — somebody who badged in at 09:20 and opened the laptop at 09:33 was
 * on time. The shift is the one assigned for that date. A day with no punch-in
 * is never late, and neither is a day nobody judged at the shift start — a
 * holiday, a weekly off, or any leave, a half day of it included (since
 * 2026-11-30 a half-day leave day is never late, whichever half). Only people
 * the attendance rules treat as STANDARD can be late at all.
 *
 * **Full day** is 7 h of counted time, **half day** 3 h 30, unless the leave
 * policy names its own minimums.
 */

export const FULL_DAY_MINUTES: number = ATTENDANCE_RULE_DEFAULTS.fullDayMinMinutes;
export const HALF_DAY_MINUTES: number = ATTENDANCE_RULE_DEFAULTS.halfDayMinMinutes;
export const DEFAULT_LATE_GRACE_MINUTES: number = ATTENDANCE_RULE_DEFAULTS.lateGraceMinutes;

export type LateStatusFacts = Pick<DayStatus, 'kind' | 'portion'>;

/**
 * Is this day outside the late check? Only an ordinary working day is judged
 * at the shift start. Any leave is not: full-day leave expects nobody, and a
 * half day of leave — either half — is never counted late.
 */
export function lateExempt(status: LateStatusFacts | null | undefined): boolean {
  if (!status) return false;
  // HOLIDAY, WEEKLY_OFF, NO_SHIFT and every kind of leave.
  return status.kind !== 'WORKING';
}

export interface LateFacts {
  /**
   * The door punch-in for that date, as an instant: its clock reading on that
   * date in the workspace timezone. Null when nobody punched in.
   */
  punchInMs: number | null;
  /** The assigned shift's start on that date, or null when none applied. */
  shiftStartMs: number | null;
  /** Company grace after the shift start. Defaults to 30 minutes. */
  graceMinutes?: number | null;
  /** What the Working Calendar says about the day, when known. */
  status?: LateStatusFacts | null;
  /**
   * How the attendance rules treat this person. Absent = STANDARD. REMOTE and
   * EXEMPT people are never late: the rules only ever judged STANDARD people,
   * and every surface (the month sheet's count, the Start column) must agree.
   */
  mode?: AttendanceRuleMode | null;
}

export function isLate(facts: LateFacts): boolean {
  if (facts.punchInMs === null) return false;
  if (facts.mode && facts.mode !== 'STANDARD') return false;
  if (facts.shiftStartMs === null || lateExempt(facts.status)) return false;
  const grace = Math.max(0, facts.graceMinutes ?? DEFAULT_LATE_GRACE_MINUTES);
  return facts.punchInMs > facts.shiftStartMs + grace * 60_000;
}

export type DayCredit = 'FULL' | 'HALF' | 'NONE';

export interface DayThresholds {
  fullDayMinutes: number;
  halfDayMinutes: number;
}

export const DEFAULT_DAY_THRESHOLDS: DayThresholds = {
  fullDayMinutes: FULL_DAY_MINUTES,
  halfDayMinutes: HALF_DAY_MINUTES,
};

/** How much of a day this many counted minutes is worth. */
export function dayCredit(minutes: number, thresholds: DayThresholds = DEFAULT_DAY_THRESHOLDS): DayCredit {
  const m = Math.max(0, minutes);
  if (m >= thresholds.fullDayMinutes) return 'FULL';
  if (m >= thresholds.halfDayMinutes) return 'HALF';
  return 'NONE';
}

/**
 * The arrival label a report prints for a day.
 *
 *  - `no_shift`     no shift applied, or the day was off for the whole day
 *  - `no_activity`  a day somebody was expected and nothing was counted
 *  - `early`        punched in before the shift start
 *  - `late`         see {@link isLate}
 *  - `on_time`      anything else with counted time, including a day with no
 *                   punch-in — without a door reading there is no arrival to
 *                   call early or late
 */
export function shiftStatusFor(input: {
  shiftStartMs: number | null;
  /** The door punch-in for the day (see {@link LateFacts.punchInMs}). */
  punchInMs: number | null;
  countedMs: number;
  graceMinutes?: number | null;
  status?: (LateStatusFacts & Partial<Pick<DayStatus, 'expectedFraction'>>) | null;
  /** The person's attendance-rule mode (see {@link LateFacts.mode}). */
  mode?: AttendanceRuleMode | null;
  /**
   * Whether the attendance rules counted this day as a late arrival, when the
   * rules are on. They apply {@link isLate} and then leave out what they do
   * not judge (an exempt person, a corrected day, today), so the label reads
   * Late exactly when the month sheet counts one.
   */
  late?: boolean;
}): ShiftStatus {
  if (input.shiftStartMs === null) return 'no_shift';
  const offAllDay = input.status
    ? input.status.kind === 'HOLIDAY'
      || input.status.kind === 'WEEKLY_OFF'
      || input.status.kind === 'NO_SHIFT'
      || input.status.expectedFraction === 0
    : false;
  if (input.countedMs <= 0) return offAllDay ? 'no_shift' : 'no_activity';
  if (input.punchInMs === null) return 'on_time';
  const late = input.late ?? isLate({
    punchInMs: input.punchInMs,
    shiftStartMs: input.shiftStartMs,
    graceMinutes: input.graceMinutes,
    status: input.status,
    mode: input.mode,
  });
  if (late) return 'late';
  return input.punchInMs < input.shiftStartMs ? 'early' : 'on_time';
}
