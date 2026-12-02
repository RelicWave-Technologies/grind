import { z } from 'zod';
import { Role } from './auth';

/**
 * Attendance rules — the company's minimum-hours and approval rules, applied to
 * every working day from the date the leave policy switches them on.
 *
 * A rule never invents a new kind of day. What it does is decide that part or
 * all of a working day was really leave, and that leave is then paid or unpaid
 * exactly the way leave filed in Lark is: drawn from the balance as far as the
 * balance reaches, Leave Without Pay past it. So the status code keeps saying
 * paid or unpaid, and the rule tag says *why* the day was leave at all.
 */

/**
 * Why a rule charged a day.
 *
 *   SHORT_DAY           a full working day short of the full-day minimum
 *   UNDER_MIN           a full working day short of the half-day minimum too
 *   HALF_DAY_SHORT      an approved half-day leave whose working half fell short
 *   WFH_UNAPPROVED      worked away from the office with no approved WFH request
 *   NO_APPLICATION      nothing worked, nothing applied for
 *   LEAVE_NOT_APPROVED  nothing worked; leave was applied for but is pending or rejected
 *   LATE                punched in after the shift start plus its grace, past the month's allowance
 *   SANDWICH            a weekly off or holiday between two working days the person was away for in full
 */
export const AttendanceRuleTagSchema = z.enum([
  'SHORT_DAY',
  'UNDER_MIN',
  'HALF_DAY_SHORT',
  'WFH_UNAPPROVED',
  'NO_APPLICATION',
  'LEAVE_NOT_APPROVED',
  'LATE',
  'SANDWICH',
]);
export type AttendanceRuleTag = z.infer<typeof AttendanceRuleTagSchema>;

/**
 * Short spellings for a grid cell, which is a dozen characters wide.
 * `LWA` — Leave Without Approval — is what the company already calls it.
 */
export const ATTENDANCE_RULE_SHORT: Record<AttendanceRuleTag, string> = {
  SHORT_DAY: 'SHORT',
  UNDER_MIN: 'UNDER HALF',
  HALF_DAY_SHORT: 'HD SHORT',
  WFH_UNAPPROVED: 'WFH NA',
  NO_APPLICATION: 'LWA',
  LEAVE_NOT_APPROVED: 'LWA PENDING',
  LATE: 'LATE',
  SANDWICH: 'SANDWICH',
};

/** Spelled out, for a legend or a tooltip. */
export const ATTENDANCE_RULE_LABEL: Record<AttendanceRuleTag, string> = {
  SHORT_DAY: 'Worked less than a full day — counted as a half day',
  UNDER_MIN: 'Worked less than half a day — counted as a full leave',
  HALF_DAY_SHORT: 'Half-day leave, but the working half fell short — counted as a full leave',
  WFH_UNAPPROVED: 'Worked from home without an approved WFH request — counted as leave',
  NO_APPLICATION: 'Absent without a leave application — leave without approval',
  LEAVE_NOT_APPROVED: 'Absent; the leave applied for was not approved — leave without approval',
  LATE: 'Late arrival past the monthly allowance — half a day of leave',
  SANDWICH: 'Week off or holiday between two working days both taken off — counts as leave too',
};

/**
 * How the rules treat one person.
 *
 *   STANDARD  every rule
 *   REMOTE    works away from the office by arrangement: no punch is expected,
 *             so the work-from-home rule is skipped; hours and absence still count
 *   EXEMPT    outside the rules entirely
 */
export const AttendanceRuleModeSchema = z.enum(['STANDARD', 'REMOTE', 'EXEMPT']);
export type AttendanceRuleMode = z.infer<typeof AttendanceRuleModeSchema>;

/** A few words each, for a list where the full sentence would wrap. */
export const ATTENDANCE_RULE_REASON: Record<AttendanceRuleTag, string> = {
  SHORT_DAY: 'Short day',
  UNDER_MIN: 'Under half a day',
  HALF_DAY_SHORT: 'Half-day leave, short hours',
  WFH_UNAPPROVED: 'WFH not approved',
  NO_APPLICATION: 'Absent, no leave applied',
  LEAVE_NOT_APPROVED: 'Absent, leave not approved',
  LATE: 'Late arrival',
  SANDWICH: 'Sandwich day',
};

/** What a rule decided about one person-day. */
export const AttendanceRuleVerdictSchema = z.object({
  tag: AttendanceRuleTagSchema,
  /** Days of the day the rule turned into leave: 0.5 or 1. */
  penaltyDays: z.number(),
  /**
   * The minimum the day fell short of, in tracked minutes, for the hour rules
   * (SHORT_DAY, UNDER_MIN, HALF_DAY_SHORT). The minimums change over time, so
   * the reason printed beside a day ("<7h", "<8h") comes from the day, not from
   * today's policy.
   */
  minMinutes: z.number().int().optional(),
});
export type AttendanceRuleVerdict = z.infer<typeof AttendanceRuleVerdictSchema>;

export const ATTENDANCE_RULE_DEFAULTS = {
  attendanceRulesFrom: null,
  /** 7 h. */
  fullDayMinMinutes: 420,
  /** 3 h 30 m. */
  halfDayMinMinutes: 210,
  /** The sandwich rule is off until a date is set. */
  sandwichRuleFrom: null,
  wfhRequiresApproval: true,
  /** Late arrivals a month that cost nothing; each one after is half a day. */
  lateAllowedPerMonth: 4,
  /** Minutes after the shift start that still count as on time. */
  lateGraceMinutes: 30,
  /** Unused since 2026-11-30: a half-day leave day is never late. Kept so the stored policy column still parses. */
  halfDayLateAfterMinute: 840,
} as const;

/**
 * One person's month on one row — the same counts as the exported sheet, the
 * salary cut, and the leave account with every change behind it.
 */
export const MonthSummaryRowSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  // People · Teams · Units · Roles, as every people table filters.
  role: Role,
  teamName: z.string().nullable(),
  unitName: z.string().nullable().default(null),
  mode: z.enum(['STANDARD', 'REMOTE', 'EXEMPT']),
  present: z.number(),
  halfDay: z.number(),
  /** Full days of leave the balance paid for. */
  pl: z.number(),
  leave: z.number(),
  lwa: z.number(),
  late: z.number(),
  salaryCut: z.number(),
  /** Days of the month salary is paid for: days in the month − salary cut. */
  payableDays: z.number(),
  account: z.object({
    opening: z.number(),
    earned: z.number(),
    /** `earned`, split by where it came from. */
    earnedMonthly: z.number(),
    earnedBirthday: z.number(),
    earnedOther: z.number(),
    paid: z.number(),
    closing: z.number(),
    lines: z.array(
      z.object({
        date: z.string(),
        kind: z.enum(['credit', 'leave']),
        label: z.string(),
        days: z.number(),
        paid: z.number().optional(),
        salaryCut: z.number().optional(),
        /** The day's code on the sheet, for a leave line. */
        code: z.string().optional(),
      }),
    ),
  }),
});
export type MonthSummaryRow = z.infer<typeof MonthSummaryRowSchema>;

export const MonthSummaryResponseSchema = z.object({
  month: z.string(),
  rulesFrom: z.string().nullable(),
  rows: z.array(MonthSummaryRowSchema),
});
export type MonthSummaryResponse = z.infer<typeof MonthSummaryResponseSchema>;

/**
 * The month performance sheet as data — the Excel's main grid, for the
 * dashboard to draw. Every cell is the string the workbook prints, so the
 * screen and the download cannot read differently.
 */
export const MonthSheetDaySchema = z.object({
  /** YYYY-MM-DD. */
  date: z.string(),
  /** Office In / Office Out, "09:42"; "--:--" when no punch. */
  officeIn: z.string(),
  officeOut: z.string(),
  /** Total Working Hours, "07:35". */
  work: z.string(),
  /** The same, as minutes — for totals over a range. */
  workMinutes: z.number(),
  /** Status — one of the display codes. */
  code: z.string(),
  /** What the status would be with nobody's correction. */
  computed: z.string(),
  /** The Why row: "<7h", "late 3", or empty. */
  why: z.string(),
  /** A late arrival this day, charged or not. */
  late: z.boolean(),
  /** Approved manual minutes inside `workMinutes`. */
  manualMinutes: z.number().default(0),
  /** What average hours divide by for this day: P 1, HD 0.5, leave / off / to come 0. */
  dayWeight: z.number().default(0),
  /** Days of leave the balance paid for this day — what it adds to PL, so PL matches the account's Paid Leave. */
  pl: z.number().default(0),
  /** Days of unpaid leave it counts under Leave: L 1, ½PL ½. */
  leave: z.number().default(0),
  /** 'Diwali', 'Paid leave' — whatever the calendar called the day. */
  label: z.string().nullable(),
  /** Set when somebody corrected the day by hand. */
  override: z.object({ code: z.string(), stale: z.boolean(), reason: z.string().default('') }).nullable(),
});
export type MonthSheetDay = z.infer<typeof MonthSheetDaySchema>;

export const MonthSheetRowSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: Role,
  teamName: z.string().nullable(),
  unitName: z.string().nullable().default(null),
  /** May the caller correct this person's days (HR: only her own team). */
  canEdit: z.boolean().default(false),
  /** The count strip opposite the name: [label, value], in sheet order. */
  counts: z.array(z.tuple([z.string(), z.string()])),
  /** The leave account line below it. */
  leave: z.array(z.tuple([z.string(), z.string()])),
  /** One per `dates` entry, same order. */
  days: z.array(MonthSheetDaySchema),
});
export type MonthSheetRow = z.infer<typeof MonthSheetRowSchema>;

export const MonthSheetResponseSchema = z.object({
  month: z.string(),
  /** 'October-2026'. */
  monthLabel: z.string(),
  companyName: z.string(),
  tz: z.string(),
  rulesFrom: z.string().nullable(),
  /** The column axis: day of month and weekday. */
  dates: z.array(z.object({ date: z.string(), day: z.number(), weekday: z.string() })),
  rows: z.array(MonthSheetRowSchema),
});
export type MonthSheetResponse = z.infer<typeof MonthSheetResponseSchema>;

/** One charged day, as the exceptions list shows it. */
export const AttendanceRuleExceptionSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  teamName: z.string().nullable(),
  unitName: z.string().nullable().default(null),
  /** YYYY-MM-DD. */
  date: z.string(),
  tag: AttendanceRuleTagSchema,
  penaltyDays: z.number(),
  /** Tracked minutes that day. */
  workMinutes: z.number(),
  /** Whether a punch was recorded — the office/home signal. */
  punched: z.boolean(),
  /** The status code the report prints for the day. */
  code: z.string(),
});
export type AttendanceRuleException = z.infer<typeof AttendanceRuleExceptionSchema>;

export const AttendanceRuleExceptionsResponseSchema = z.object({
  month: z.string(),
  /** null when the rules are off. */
  rulesFrom: z.string().nullable(),
  exceptions: z.array(AttendanceRuleExceptionSchema),
});
export type AttendanceRuleExceptionsResponse = z.infer<typeof AttendanceRuleExceptionsResponseSchema>;

/**
 * The minimums on a day with an approved early log-out (Lark's "Early Log-Out
 * Request"): leaving early with permission, 6 h is a full day and 3 h a half
 * day — or the policy's own minimums, where those are lower still.
 */
export const EARLY_LOGOUT_FULL_DAY_MINUTES = 6 * 60;
export const EARLY_LOGOUT_HALF_DAY_MINUTES = 3 * 60;

/**
 * What a day reads as to a person — six words HR already uses. The month sheet
 * and the dashboard chips print these; the detailed codes underneath
 * (`PL_HD/LWP_HD` and the rest) stay internal, because whether a half was
 * paid is one Salary Cut figure, not something to decode in every cell.
 *
 *   P    present, a full day
 *   HD   half day — worked half, the other half was leave
 *   PL   paid leave — a full day of leave the balance paid for
 *   ½PL  a full day of leave the balance paid half of — half paid, half unpaid
 *   L    leave the balance paid none of — approved, or made leave by a rule
 *   LWA  leave without approval — absent with no approved application
 *   HL   company holiday
 *   WO   weekly off
 *   --   no shift assigned
 */
export type DisplayDayCode = 'P' | 'HD' | 'PL' | '½PL' | 'L' | 'LWA' | 'HL' | 'WO' | '--';

/**
 * A display code as a CSS class suffix: "½PL" → "half-pl", "--" → "none".
 * Shared so the month sheet, the report chips and the legend agree.
 */
export function displayCodeSlug(code: string): string {
  if (code === '--') return 'none';
  return code.replace('½', 'half-').toLowerCase();
}

export function displayDayCode(code: string, ruleTag?: AttendanceRuleTag | null): DisplayDayCode {
  switch (code) {
    case 'P': return 'P';
    case 'PL_HD':
    case 'LWP_HD': return 'HD';
    // A full day away the balance reached halfway: say so, rather than an L
    // that hides the half day of balance it did spend.
    case 'PL_HD/LWP_HD': return '½PL';
    case 'HL': return 'HL';
    case 'WO': return 'WO';
    case '--': return '--';
    // Absent with nothing approved is exactly what LWA means.
    case 'A': return 'LWA';
  }
  if (ruleTag === 'NO_APPLICATION' || ruleTag === 'LEAVE_NOT_APPROVED') return 'LWA';
  // A full day the balance paid for in full; anything short of that is L.
  return code === 'PL' ? 'PL' : 'L';
}

export const DISPLAY_DAY_LABEL: Record<DisplayDayCode, string> = {
  P: 'Present',
  HD: 'Half day',
  PL: 'Paid leave',
  '½PL': 'Half paid leave — ½ day from the balance, ½ day unpaid',
  L: 'Leave — not covered by the balance',
  LWA: 'Leave without approval',
  HL: 'Holiday',
  WO: 'Weekly off',
  '--': 'No shift',
};

/**
 * The minimum hours that applied before a change. Each era covers the dates
 * before `until` (and on or after the previous era's `until`); dates on or
 * after the last era's `until` use the policy's current minimums. A change to
 * the minimums therefore never re-judges a day that was already judged.
 */
export const AttendanceMinimumsEraSchema = z.object({
  /** First YYYY-MM-DD these minimums no longer applied to. */
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  fullDayMinMinutes: z.number().int(),
  halfDayMinMinutes: z.number().int(),
});
export type AttendanceMinimumsEra = z.infer<typeof AttendanceMinimumsEraSchema>;

/** Read the stored history, dropping anything malformed, oldest first. */
export function parseMinimumsHistory(raw: unknown): AttendanceMinimumsEra[] {
  if (!Array.isArray(raw)) return [];
  const eras: AttendanceMinimumsEra[] = [];
  for (const item of raw) {
    const parsed = AttendanceMinimumsEraSchema.safeParse(item);
    if (parsed.success) eras.push(parsed.data);
  }
  return eras.sort((a, b) => a.until.localeCompare(b.until));
}

/** The minimum hours in force on a date. */
export function minimumsOn(
  date: string,
  current: { fullDayMinMinutes: number; halfDayMinMinutes: number },
  history: readonly AttendanceMinimumsEra[],
): { fullDayMinMinutes: number; halfDayMinMinutes: number } {
  for (const era of history) {
    if (date < era.until) return { fullDayMinMinutes: era.fullDayMinMinutes, halfDayMinMinutes: era.halfDayMinMinutes };
  }
  return { fullDayMinMinutes: current.fullDayMinMinutes, halfDayMinMinutes: current.halfDayMinMinutes };
}
