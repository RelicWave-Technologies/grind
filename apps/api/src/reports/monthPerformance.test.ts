import { describe, it, expect } from 'vitest';
import { displayDayCode, type AttendanceOverrideCode, type DayStatus, type WorkingDayKind } from '@grind/types';
import type { PunchLookup } from '../attendance/punches';
import {
  buildMonthPerformance,
  computedCodeWithRule,
  fmtClock,
  fmtMinutes,
  formatMonthPerformanceCsv,
  monthDates,
  monthPerformanceBlock,
  monthPerformanceGridRows,
  monthSheetResponse,
  monthPerformanceLeavePairs,
  monthPerformanceSummaryPairs,
  salaryCutDays,
  sheetWhy,
  leaveCounts,
  type MonthPerformanceDay,
  type MonthPerformanceUser,
} from './monthPerformance';

/**
 * Presence comes from Timo's tracked time; holiday, weekly off and leave come
 * from the Lark-fed Working Calendar; the punch record supplies Office In and
 * Office Out and nothing else.
 *
 * The assertions that matter most are the ones about which source wins. A
 * calendar day off has to beat tracked time, tracked time has to beat a badge
 * reading, and neither may be quietly upgraded the way a pay calculation would
 * upgrade it — that last one is what makes this an attendance record rather than a
 * pay sheet.
 */

const user: MonthPerformanceUser = {
  id: 'u1',
  name: 'Deepali Verma',
  email: 'deepali@emiactech.com',
  teamName: 'Technical',
};

function status(date: string, kind: WorkingDayKind, over: Partial<DayStatus> = {}): DayStatus {
  const away = kind === 'HOLIDAY' || kind === 'PAID_LEAVE' || kind === 'UNPAID_LEAVE';
  return {
    date,
    kind,
    portion: away ? 'FULL' : null,
    paid: kind === 'HOLIDAY' || kind === 'PAID_LEAVE',
    chargedDays: kind === 'PAID_LEAVE' ? 1 : 0,
    expectedFraction: away ? 0 : kind === 'WORKING' ? 1 : 0,
    shiftName: 'General',
    label: null,
    ...over,
  };
}

/** 'HH:MM' -> minutes since midnight, so the fixtures read like the report. */
function at(clock: string): number {
  const [h, m] = clock.split(':').map((n) => Number.parseInt(n, 10));
  return h! * 60 + m!;
}

const noPunches: PunchLookup = () => null;

function report(opts: {
  statuses?: Record<string, DayStatus>;
  punches?: Record<string, { in: string | null; out: string | null }>;
  /** Tracked minutes per date. Absent from the map means nothing tracked. */
  tracked?: Record<string, number>;
  month?: string;
}) {
  const month = opts.month ?? '2026-08';
  const punchFor: PunchLookup = opts.punches
    ? (_u, date) => {
        const p = opts.punches![date];
        return p ? { inMinute: p.in ? at(p.in) : null, outMinute: p.out ? at(p.out) : null } : null;
      }
    : noPunches;
  return buildMonthPerformance({
    month,
    tz: 'Asia/Kolkata',
    companyName: 'EMIAC TECHNOLOGIES PRIVATE LIMITED',
    users: [user],
    dayStatusFor: (_u, date) => opts.statuses?.[date] ?? null,
    trackedMsFor: (_u, date) => (opts.tracked?.[date] ?? 0) * 60_000,
    punchFor,
    generatedAtMs: Date.UTC(2026, 8, 1),
  });
}

/** Codes keyed by date, which is what most assertions here are about. */
function codes(opts: Parameters<typeof report>[0]) {
  return Object.fromEntries(report(opts).rows[0]!.days.map((d) => [d.date, d.code]));
}

describe('a day is present or absent, with no minimum', () => {
  const working = (date: string) => status(date, 'WORKING');

  it.each([
    [12 * 60, 'P'],
    [8 * 60, 'P'],
    [4 * 60, 'P'],
    [30, 'P'],
    [1, 'P'],
    [0, 'A'],
  ])('%i tracked minutes reads %s', (minutes, expected) => {
    const c = codes({
      statuses: { '2026-08-03': working('2026-08-03') },
      tracked: { '2026-08-03': minutes },
    });
    expect(c['2026-08-03']).toBe(expected);
  });

  it('never produces a half day from hours, at any number of them', () => {
    // The only way to read HD is approved half-day leave. Hours cannot make one.
    for (const minutes of [1, 60, 4 * 60, 6 * 60, 8 * 60 - 1, 12 * 60]) {
      const c = codes({
        statuses: { '2026-08-03': working('2026-08-03') },
        tracked: { '2026-08-03': minutes },
      });
      expect(c['2026-08-03']).not.toBe('PL_HD');
    }
  });

  it('marks a badged day absent only when nothing at all was tracked', () => {
    const built = report({
      statuses: {
        '2026-08-04': status('2026-08-04', 'WORKING'),
        '2026-08-05': status('2026-08-05', 'WORKING'),
      },
      punches: {
        '2026-08-04': { in: '09:55', out: '18:12' },
        '2026-08-05': { in: '09:40', out: '18:05' },
      },
      tracked: { '2026-08-04': 150 },
    });
    const byDate = new Map(built.rows[0]!.days.map((d) => [d.date, d]));
    // Two and a half hours is still work, so the day is present.
    expect(byDate.get('2026-08-04')!.code).toBe('P');
    expect(fmtMinutes(byDate.get('2026-08-04')!.workMinutes)).toBe('02:30');
    // Badged all day, nothing recorded: absent, and the badge times still show.
    expect(byDate.get('2026-08-05')!.code).toBe('A');
    expect(fmtClock(byDate.get('2026-08-05')!.punchInMinute)).toBe('09:40');
    expect(fmtClock(byDate.get('2026-08-05')!.punchOutMinute)).toBe('18:05');
  });

  it('counts a day with tracked time and no punch at all', () => {
    const c = codes({
      statuses: { '2026-08-03': status('2026-08-03', 'WORKING') },
      tracked: { '2026-08-03': 9 * 60 },
    });
    expect(c['2026-08-03']).toBe('P');
  });

  it('never upgrades a thin day because the month total was good', () => {
    // A monthly pay guarantee would upgrade every day once the month total
    // cleared a floor. Nothing here does that — each day stands on its own.
    const statuses: Record<string, DayStatus> = {};
    const tracked: Record<string, number> = {};
    for (let d = 1; d <= 19; d++) {
      const date = `2026-08-${String(d).padStart(2, '0')}`;
      statuses[date] = status(date, 'WORKING');
      tracked[date] = 9 * 60;
    }
    // Nothing tracked on the 20th, in a month that is otherwise full.
    statuses['2026-08-20'] = status('2026-08-20', 'WORKING');

    const c = codes({ statuses, tracked });
    expect(c['2026-08-01']).toBe('P');
    expect(c['2026-08-20']).toBe('A');
  });
});

describe('the calendar outranks tracked time', () => {
  it('names holiday, weekly off, paid leave and unpaid leave', () => {
    const c = codes({
      statuses: {
        '2026-08-03': status('2026-08-03', 'HOLIDAY', { label: 'Independence Day' }),
        '2026-08-04': status('2026-08-04', 'WEEKLY_OFF'),
        '2026-08-05': status('2026-08-05', 'PAID_LEAVE', { label: 'Paid leave' }),
        '2026-08-06': status('2026-08-06', 'UNPAID_LEAVE', { label: 'Unpaid leave' }),
      },
    });
    expect(c['2026-08-03']).toBe('HL');
    expect(c['2026-08-04']).toBe('WO');
    expect(c['2026-08-05']).toBe('PL');
    expect(c['2026-08-06']).toBe('LWP');
  });

  it('keeps the holiday code when somebody worked anyway, and still shows their hours', () => {
    const built = report({
      statuses: { '2026-08-03': status('2026-08-03', 'HOLIDAY', { label: 'Diwali' }) },
      punches: { '2026-08-03': { in: '09:27', out: '18:27' } },
      tracked: { '2026-08-03': 8 * 60 + 15 },
    });
    const day = built.rows[0]!.days.find((d) => d.date === '2026-08-03')!;
    expect(day.code).toBe('HL');
    expect(fmtMinutes(day.workMinutes)).toBe('08:15');
    expect(day.label).toBe('Diwali');
  });

  it('reads paid half-day leave as PL_HD whether or not the other half was worked', () => {
    const half = (date: string) =>
      status(date, 'PAID_LEAVE', {
        portion: 'FIRST_HALF',
        expectedFraction: 0.5,
        chargedDays: 0.5,
        label: 'Paid leave',
      });
    const c = codes({
      statuses: { '2026-08-10': half('2026-08-10'), '2026-08-11': half('2026-08-11') },
      tracked: { '2026-08-10': 5 * 60 },
    });
    expect(c['2026-08-10']).toBe('PL_HD');
    expect(c['2026-08-11']).toBe('PL_HD');
  });

  it('separates a half day the balance paid for from one it did not', () => {
    const half = (date: string, kind: 'PAID_LEAVE' | 'UNPAID_LEAVE') =>
      status(date, kind, {
        portion: 'FIRST_HALF',
        expectedFraction: 0.5,
        chargedDays: kind === 'PAID_LEAVE' ? 0.5 : 0,
        label: kind === 'PAID_LEAVE' ? 'Paid leave' : 'Unpaid leave',
      });
    const c = codes({
      statuses: {
        '2026-08-10': half('2026-08-10', 'PAID_LEAVE'),
        '2026-08-11': half('2026-08-11', 'UNPAID_LEAVE'),
      },
    });
    // The whole point of the split: before it, both of these read 'HD' and the
    // report could not say which half day anybody had actually been paid for.
    expect(c['2026-08-10']).toBe('PL_HD');
    expect(c['2026-08-11']).toBe('LWP_HD');
  });

  it('draws a full day the balance reached halfway as both codes at once', () => {
    const c = codes({
      statuses: {
        '2026-08-10': status('2026-08-10', 'PAID_LEAVE', { label: 'Paid leave', fundedDays: 0.5 }),
        '2026-08-11': status('2026-08-11', 'PAID_LEAVE', { label: 'Paid leave', fundedDays: 1 }),
      },
    });
    expect(c['2026-08-10']).toBe('PL_HD/LWP_HD');
    expect(c['2026-08-11']).toBe('PL');
  });

  it('leaves a day alone when nobody asked the ledger about it', () => {
    // `fundedDays` absent means the caller handed the calendar no ledger, and
    // approved paid leave is simply paid — the answer before any of this.
    const c = codes({
      statuses: { '2026-08-12': status('2026-08-12', 'PAID_LEAVE', { label: 'Paid leave' }) },
    });
    expect(c['2026-08-12']).toBe('PL');
  });

  it('counts the two half days separately, and still accounts for every day', () => {
    const half = (date: string, kind: 'PAID_LEAVE' | 'UNPAID_LEAVE') =>
      status(date, kind, { portion: 'SECOND_HALF', expectedFraction: 0.5, chargedDays: 0 });
    const totals = report({
      statuses: {
        '2026-08-03': half('2026-08-03', 'PAID_LEAVE'),
        '2026-08-04': half('2026-08-04', 'UNPAID_LEAVE'),
        '2026-08-05': half('2026-08-05', 'UNPAID_LEAVE'),
      },
    }).rows[0]!.totals;
    expect(totals.paidHalfDay).toBe(1);
    expect(totals.unpaidHalfDay).toBe(2);
  });

  it('says nothing about a day with no shift and nothing tracked, rather than absent', () => {
    expect(codes({ statuses: { '2026-08-03': status('2026-08-03', 'NO_SHIFT') } })['2026-08-03']).toBe('--');
    expect(codes({})['2026-08-03']).toBe('--');
  });

  it('still credits a no-shift day that was actually worked', () => {
    const c = codes({
      statuses: { '2026-08-03': status('2026-08-03', 'NO_SHIFT') },
      tracked: { '2026-08-03': 9 * 60 },
    });
    expect(c['2026-08-03']).toBe('P');
  });

  it('is a pure function of the two inputs', () => {
    expect(computedCodeWithRule(null, 1, null, undefined)).toBe('P');
    expect(computedCodeWithRule(null, 0, null, undefined)).toBe('--');
    expect(computedCodeWithRule(status('2026-08-03', 'WORKING'), 0, null, undefined)).toBe('A');
  });
});

describe('punches are shown as recorded, never invented', () => {
  it('prints a dash for a side that was not recorded', () => {
    const row = report({
      statuses: { '2026-08-03': status('2026-08-03', 'WORKING') },
      punches: { '2026-08-03': { in: '10:14', out: null } },
    }).rows[0]!;
    const day = row.days.find((d) => d.date === '2026-08-03')!;
    expect(fmtClock(day.punchInMinute)).toBe('10:14');
    expect(fmtClock(day.punchOutMinute)).toBe('--:--');
    expect(fmtClock(null)).toBe('--:--');
  });
});

describe('totals', () => {
  it('counts every day exactly once and sums work past 24 hours', () => {
    const statuses: Record<string, DayStatus> = {};
    const punches: Record<string, { in: string | null; out: string | null }> = {};
    for (const date of monthDates('2026-08')) statuses[date] = status(date, 'WORKING');
    statuses['2026-08-02'] = status('2026-08-02', 'WEEKLY_OFF');
    statuses['2026-08-15'] = status('2026-08-15', 'HOLIDAY');
    statuses['2026-08-17'] = status('2026-08-17', 'PAID_LEAVE');
    statuses['2026-08-18'] = status('2026-08-18', 'UNPAID_LEAVE');
    statuses['2026-08-19'] = status('2026-08-19', 'PAID_LEAVE', {
      portion: 'SECOND_HALF', expectedFraction: 0.5, chargedDays: 0.5,
    });
    // 18 worked days at 8:15 tracked each.
    const tracked: Record<string, number> = {};
    for (let d = 3; d <= 14; d++) tracked[`2026-08-${String(d).padStart(2, '0')}`] = 8 * 60 + 15;
    for (let d = 20; d <= 25; d++) tracked[`2026-08-${String(d).padStart(2, '0')}`] = 8 * 60 + 15;

    const totals = report({ statuses, punches, tracked }).rows[0]!.totals;
    expect(totals).toMatchObject({
      present: 18, weeklyOff: 1, holiday: 1, paidLeave: 1, unpaidLeave: 1,
      paidHalfDay: 1, unpaidHalfDay: 0, splitLeave: 0, noShift: 0,
    });
    // 31 days, every one accounted for by exactly one code.
    const counted = totals.present + totals.paidHalfDay + totals.unpaidHalfDay
      + totals.splitLeave + totals.weeklyOff + totals.holiday
      + totals.paidLeave + totals.unpaidLeave + totals.absent + totals.noShift;
    expect(counted).toBe(31);
    expect(fmtMinutes(totals.workMinutes)).toBe('148:30'); // 18 x 8:15
  });

  it('sums a long day into the month total without wrapping', () => {
    const totals = report({
      statuses: { '2026-08-03': status('2026-08-03', 'WORKING') },
      tracked: { '2026-08-03': 11 * 60 + 58 },
    }).rows[0]!.totals;
    expect(fmtMinutes(totals.workMinutes)).toBe('11:58');
  });

  it('rounds the month total once, not day by day', () => {
    // Four days of 8h 0m 20s: each day reads 08:00, the month 32:01 — not
    // 32:00 from adding four rounded days.
    const dates = ['2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06'];
    const row = report({
      statuses: Object.fromEntries(dates.map((d) => [d, status(d, 'WORKING')])),
      tracked: Object.fromEntries(dates.map((d) => [d, 8 * 60 + 1 / 3])),
    }).rows[0]!;
    expect(fmtMinutes(row.days.find((d) => d.date === '2026-08-03')!.workMinutes)).toBe('08:00');
    expect(fmtMinutes(row.totals.workMinutes)).toBe('32:01');
  });
});

describe('the grid', () => {
  it('spans the whole month even when only a few days have anything', () => {
    expect(monthDates('2026-08')).toHaveLength(31);
    expect(monthDates('2026-02')).toHaveLength(28);
    expect(monthDates('2028-02')).toHaveLength(29);
    const built = report({ punches: { '2026-08-03': { in: '09:00', out: '18:00' } } });
    expect(built.dates).toHaveLength(31);
    expect(built.monthLabel).toBe('August-2026');
  });

  it('lays a person out as the eight rows the report uses', () => {
    const built = report({ statuses: { '2026-08-01': status('2026-08-01', 'WORKING') } });
    const block = monthPerformanceBlock(built, built.rows[0]!);
    expect(block).toHaveLength(8);
    expect(block[0]!.slice(0, 2)).toEqual(['Dept. Name', 'Technical']);
    expect(block[2]!.slice(1, 4)).toEqual(['1', '2', '3']);
    expect(block[3]![1]).toBe('Sat'); // 2026-08-01 is a Saturday
    expect(block.slice(4).map((r) => r[0])).toEqual([
      'Office In', 'Office Out', 'Total Working Hours', 'Status',
    ]);
    // Label column plus one cell per day of the month.
    for (const row of block.slice(2)) expect(row).toHaveLength(32);
  });

  it('quotes a name containing a comma so the CSV keeps its shape', () => {
    const built = report({});
    built.rows[0]!.user.name = 'Verma, Deepali';
    const csv = formatMonthPerformanceCsv(built);
    expect(csv).toContain('"Verma, Deepali"');
    expect(csv.split('\n')[2]!.split(',')).toHaveLength(32);
  });
});

describe('a full day of leave the balance paid half of', () => {
  it('reads ½PL, and counts half under PL and half under Leave', () => {
    expect(displayDayCode('PL_HD/LWP_HD')).toBe('½PL');
    expect(displayDayCode('PL')).toBe('PL');
    expect(displayDayCode('LWP')).toBe('L');
    const day = (code: string) => ({ code, rule: null }) as Pick<MonthPerformanceDay, 'code' | 'rule'>;
    // One ½PL day, three unpaid days and one fully paid day.
    expect(leaveCounts([day('PL_HD/LWP_HD'), day('LWP'), day('LWP'), day('LWP'), day('PL')])).toEqual({ pl: 1.5, leave: 3.5 });
  });
});

describe('a half day whose leave half the balance paid', () => {
  const day = (code: string, tag: string | null = null) =>
    ({ code, rule: tag ? { tag, penaltyDays: 0.5 } : null }) as Pick<MonthPerformanceDay, 'code' | 'rule'>;

  it('reads HD and counts ½ under PL, so PL matches the paid leave', () => {
    expect(displayDayCode('PL_HD')).toBe('HD');
    // A manager's two half-day corrections the balance paid for: 1 day of PL.
    expect(leaveCounts([day('PL_HD'), day('PL_HD')])).toEqual({ pl: 1, leave: 0 });
  });

  it('counts nothing for an unpaid half day, which the salary cut already carries', () => {
    expect(leaveCounts([day('LWP_HD'), day('LWP_HD', 'SHORT_DAY')])).toEqual({ pl: 0, leave: 0 });
  });

  it('keeps leave without approval out of both counts', () => {
    expect(leaveCounts([day('A'), day('LWP', 'NO_APPLICATION')])).toEqual({ pl: 0, leave: 0 });
  });

  it('takes PL from what the balance paid when the account is known', () => {
    const paid = (code: string, paidLeaveDays: number, tag: string | null = null) =>
      ({ ...day(code, tag), paidLeaveDays }) as Pick<MonthPerformanceDay, 'code' | 'rule' | 'paidLeaveDays'>;
    // An absence the balance covered reads LWA but was paid; a manager's half
    // day on a weekly off reads HD but cost the balance nothing.
    expect(leaveCounts([paid('PL', 1, 'NO_APPLICATION'), paid('PL_HD', 0), paid('PL_HD', 0.5), paid('LWP', 0)]))
      .toEqual({ pl: 1.5, leave: 1 });
  });

  it('adds up with every other kind of leave day', () => {
    expect(leaveCounts([day('PL'), day('PL_HD'), day('PL_HD/LWP_HD'), day('LWP'), day('LWP_HD'), day('P'), day('WO')]))
      .toEqual({ pl: 2, leave: 1.5 });
  });
});

describe('the Why row says when an early log-out was approved', () => {
  const report = { ruleMinutes: { fullDay: 480, halfDay: 240, lateAllowed: 4, lateGrace: 30 } };
  it('on its own, beside a rule, and beside a late arrival', () => {
    expect(sheetWhy(report, { rule: null, earlyLogout: true })).toBe('early out');
    expect(sheetWhy(report, { rule: { tag: 'SHORT_DAY', penaltyDays: 0.5, minMinutes: 360 }, earlyLogout: true })).toBe('<6h · early out');
    expect(sheetWhy(report, { rule: null, late: 2, earlyLogout: true })).toBe('late 2 · early out');
    expect(sheetWhy(report, { rule: null, late: 2 })).toBe('late 2');
  });
});

describe('durations are hours, not a time of day', () => {
  it('does not wrap a month total at 24 hours', () => {
    expect(fmtMinutes(146 * 60 + 20)).toBe('146:20');
    expect(fmtMinutes(0)).toBe('00:00');
  });
});

describe('a human correction to a day', () => {
  const overrideReport = (opts: {
    statuses?: Record<string, DayStatus>;
    tracked?: Record<string, number>;
    overrides?: Record<string, { code: AttendanceOverrideCode; computedCode: string | null }>;
  }) =>
    buildMonthPerformance({
      month: '2026-08',
      tz: 'Asia/Kolkata',
      companyName: 'EMIAC',
      users: [user],
      dayStatusFor: (_u, date) => opts.statuses?.[date] ?? null,
      trackedMsFor: (_u, date) => (opts.tracked?.[date] ?? 0) * 60_000,
      punchFor: noPunches,
      overrideFor: (_u, date) => opts.overrides?.[date] ?? null,
      generatedAtMs: Date.UTC(2026, 8, 1),
    });

  const dayOf = (r: ReturnType<typeof overrideReport>, date: string) =>
    r.rows[0]!.days.find((d) => d.date === date)!;

  it('reads a correction written before half days split as a paid half day', () => {
    // `HD` was retired when half days started saying whether a balance paid for
    // them. The stored value is left alone — its author chose it — and only the
    // rendering moves on, so an old correction still reads as a half day.
    const built = overrideReport({
      statuses: { '2026-08-06': status('2026-08-06', 'WORKING') },
      overrides: { '2026-08-06': { code: 'HD', computedCode: 'A' } },
    });
    expect(dayOf(built, '2026-08-06').code).toBe('PL_HD');
  });

  it('wins over an absent day the machine could not vouch for', () => {
    // The Pallavi case: badged in all day, agent died at 15:37, nothing tracked.
    const built = overrideReport({
      statuses: { '2026-08-31': status('2026-08-31', 'WORKING') },
      overrides: { '2026-08-31': { code: 'P', computedCode: 'A' } },
    });
    const day = dayOf(built, '2026-08-31');
    expect(day.code).toBe('P');
    expect(day.override).toEqual({ code: 'P', stale: false });
  });

  it('wins over the calendar too', () => {
    const built = overrideReport({
      statuses: { '2026-08-17': status('2026-08-17', 'PAID_LEAVE', { label: 'Paid leave' }) },
      overrides: { '2026-08-17': { code: 'P', computedCode: 'PL' } },
    });
    expect(dayOf(built, '2026-08-17').code).toBe('P');
  });

  it('leaves the hours alone — they still report what was tracked', () => {
    const built = overrideReport({
      statuses: { '2026-08-31': status('2026-08-31', 'WORKING') },
      tracked: { '2026-08-31': 337 },
      overrides: { '2026-08-31': { code: 'P', computedCode: 'A' } },
    });
    const day = dayOf(built, '2026-08-31');
    expect(day.code).toBe('P');
    expect(fmtMinutes(day.workMinutes)).toBe('05:37');
  });

  it('flags a day whose computed answer has changed since the correction', () => {
    // Marked present when the day computed as A. Leave has since arrived from
    // Lark, so the two no longer agree about a day they once agreed on.
    const built = overrideReport({
      statuses: { '2026-08-17': status('2026-08-17', 'PAID_LEAVE') },
      overrides: { '2026-08-17': { code: 'P', computedCode: 'A' } },
    });
    const day = dayOf(built, '2026-08-17');
    expect(day.code).toBe('P');
    expect(day.override).toEqual({ code: 'P', stale: true });
  });

  it('counts the corrected code, not the computed one', () => {
    const statuses: Record<string, DayStatus> = {};
    for (const d of monthDates('2026-08')) statuses[d] = status(d, 'WORKING');
    const built = overrideReport({
      statuses,
      overrides: {
        '2026-08-03': { code: 'P', computedCode: 'A' },
        '2026-08-04': { code: 'PL', computedCode: 'A' },
      },
    });
    expect(built.rows[0]!.totals.present).toBe(1);
    expect(built.rows[0]!.totals.paidLeave).toBe(1);
  });

  it('leaves an uncorrected day exactly as it was', () => {
    const built = overrideReport({
      statuses: { '2026-08-03': status('2026-08-03', 'WORKING') },
      tracked: { '2026-08-03': 480 },
    });
    const day = dayOf(built, '2026-08-03');
    expect(day.code).toBe('P');
    expect(day.override).toBeNull();
  });
});

describe('the leave account the month left behind', () => {
  const build = (extra: Partial<Parameters<typeof buildMonthPerformance>[0]>) =>
    buildMonthPerformance({
      month: '2026-08',
      tz: 'Asia/Kolkata',
      companyName: 'EMIAC',
      users: [user],
      dayStatusFor: () => null,
      trackedMsFor: () => 0,
      punchFor: noPunches,
      generatedAtMs: Date.UTC(2026, 8, 1),
      ...extra,
    });

  it('prints opening, monthly, birthday, paid and closing — and they add up', () => {
    const lines = [
      { date: '2026-08-01', kind: 'credit' as const, label: 'Monthly leave', days: 1 },
      { date: '2026-08-12', kind: 'credit' as const, label: 'Birthday leave', days: 1 },
    ];
    const rep = build({ leaveAccountFor: () => ({ opening: 1.5, earned: 2, paid: 2, closing: 1.5, lines }) });
    expect(monthPerformanceLeavePairs(rep.rows[0]!)).toEqual([
      ['Opening Balance', '1.5'],
      ['Monthly Leave', '1'],
      ['Birthday Leave', '1'],
      ['Paid Leave', '2'],
      ['Closing Balance', '1.5'],
    ]);
  });

  it('shows admin changes as Adjusted only when there were any', () => {
    const lines = [
      { date: '2026-08-01', kind: 'credit' as const, label: 'Monthly leave', days: 1 },
      { date: '2026-08-20', kind: 'credit' as const, label: 'Added by admin: Diwali bonus', days: 2 },
    ];
    const rep = build({ leaveAccountFor: () => ({ opening: 0, earned: 3, paid: 0, closing: 3, lines }) });
    expect(monthPerformanceLeavePairs(rep.rows[0]!)).toContainEqual(['Adjusted', '2']);
  });

  it('gives somebody with no leave history an account of zeros, not a blank', () => {
    const rep = build({ leaveAccountFor: () => undefined });
    expect(rep.rows[0]!.leaveAccount).toEqual({ opening: 0, earned: 0, paid: 0, closing: 0, lines: [] });
  });

  it('counts the sheet codes and turns unpaid leave into payable days', () => {
    const rep = build({
      dayStatusFor: (_u, date) =>
        date === '2026-08-03' ? status(date, 'UNPAID_LEAVE') : date === '2026-08-04' ? status(date, 'WORKING') : null,
      trackedMsFor: (_u, date) => (date === '2026-08-04' ? 480 * 60_000 : 0),
    });
    expect(monthPerformanceSummaryPairs(rep, rep.rows[0]!)).toEqual([
      ['Present', '1'],
      ['Half Day', '0'],
      ['PL', '0'],
      ['Leave', '1'],
      ['LWA', '0'],
      ['Late', '0'],
      // 8 h over the one day worked: the unpaid 3rd is leave, not divided by.
      ['Avg Hours', '08:00'],
      ['Manual Time', '00:00'],
      // August has 31 days; one unpaid day.
      ['Payable Days', '30 of 31'],
    ]);
  });

  it('averages every hour, a Sunday worked included, over working days only, and adds up manual time', () => {
    const rep = build({
      // Mon 3 and Tue 4 are working days; Sun 9 is a weekly off somebody worked.
      dayStatusFor: (_u, date) =>
        date === '2026-08-03' || date === '2026-08-04' ? status(date, 'WORKING') : date === '2026-08-09' ? status(date, 'WEEKLY_OFF') : null,
      trackedMsFor: (_u, date) => (date === '2026-08-03' ? 480 : date === '2026-08-04' ? 420 : date === '2026-08-09' ? 120 : 0) * 60_000,
      manualMsFor: (_u, date) => (date === '2026-08-04' ? 90 * 60_000 : 0),
    });
    const pairs = monthPerformanceSummaryPairs(rep, rep.rows[0]!);
    // (8 h + 7 h + 2 h) / 2 working days.
    expect(pairs).toContainEqual(['Avg Hours', '08:30']);
    expect(pairs).toContainEqual(['Manual Time', '01:30']);
  });

  it('divides by a half day as half and leaves full-day leave out', () => {
    const halfLeave = (date: string) =>
      status(date, 'PAID_LEAVE', { portion: 'FIRST_HALF', expectedFraction: 0.5, chargedDays: 0.5 });
    const rep = build({
      dayStatusFor: (_u, date) =>
        date === '2026-08-03' || date === '2026-08-04' ? status(date, 'WORKING')
          : date === '2026-08-05' ? halfLeave(date)
            : date === '2026-08-06' ? status(date, 'PAID_LEAVE')
              : null,
      trackedMsFor: (_u, date) => (date === '2026-08-03' || date === '2026-08-04' ? 480 : date === '2026-08-05' ? 240 : 0) * 60_000,
    });
    // 8 + 8 + 4 = 20 h over P 1 + P 1 + HD 0.5 = 2.5 days; the paid leave day is not divided by.
    expect(monthPerformanceSummaryPairs(rep, rep.rows[0]!)).toContainEqual(['Avg Hours', '08:00']);
  });

  it('does not divide by working days still to come', () => {
    const rep = build({
      today: '2026-08-04',
      dayStatusFor: (_u, date) => status(date, 'WORKING'),
      trackedMsFor: (_u, date) => (date <= '2026-08-04' ? 480 * 60_000 : 0),
    });
    expect(monthPerformanceSummaryPairs(rep, rep.rows[0]!)).toContainEqual(['Avg Hours', '08:00']);
  });

  it('counts payable days only from the person\'s start date', () => {
    const rep = build({
      users: [{ ...user, startDate: '2026-08-22' }],
      dayStatusFor: (_u, date) => (date === '2026-08-24' ? status(date, 'UNPAID_LEAVE') : null),
    });
    // 22–31 August is 10 days; one of them unpaid.
    expect(monthPerformanceSummaryPairs(rep, rep.rows[0]!)).toContainEqual(['Payable Days', '9 of 10']);
  });

  it('counts payable days only up to today in a month still running', () => {
    const rep = build({
      today: '2026-08-20',
      dayStatusFor: (_u, date) => (date === '2026-08-05' ? status(date, 'UNPAID_LEAVE') : null),
    });
    // 1–20 August is 20 days; one of them unpaid. The 11 days to come are not paid yet.
    expect(monthPerformanceSummaryPairs(rep, rep.rows[0]!)).toContainEqual(['Payable Days', '19 of 20']);
  });

  it('cuts a day a manager marked absent once the rules are on', () => {
    // Found on the Nov 2026 sheet: a manager's "A" on a working day is
    // LWA on the sheet, and it has to cost a day of salary like any other
    // leave without approval — not be left out of the cut.
    const rep = build({
      rulesFrom: '2026-08-01',
      dayStatusFor: (_u, date) =>
        date === '2026-08-03' ? status(date, 'WORKING') : date === '2026-08-04' ? status(date, 'UNPAID_LEAVE') : null,
      overrideFor: (_u, date) => (date === '2026-08-03' ? { code: 'A', computedCode: 'LWP' } : null),
    });
    const row = rep.rows[0]!;
    expect(row.days.find((d) => d.date === '2026-08-03')!.code).toBe('A');
    expect(row.totals.chargedAbsent).toBe(1);
    expect(salaryCutDays(row.totals)).toBe(2);
    const pairs = monthPerformanceSummaryPairs(rep, row);
    expect(pairs).toContainEqual(['LWA', '1']);
    expect(pairs).toContainEqual(['Payable Days', '29 of 31']);
  });

  it('cuts nothing for an absent day before the rules start', () => {
    // Before the rules an absent day only means nothing was tracked — the
    // tracker was still being rolled out — so it costs no salary.
    const rep = build({
      rulesFrom: '2026-08-10',
      dayStatusFor: (_u, date) => (date === '2026-08-03' || date === '2026-08-12' ? status(date, 'WORKING') : null),
      overrideFor: (_u, date) => (date === '2026-08-12' ? { code: 'A', computedCode: 'LWP' } : null),
    });
    const row = rep.rows[0]!;
    expect(row.totals.absent).toBe(2);
    expect(row.totals.chargedAbsent).toBe(1);
    expect(monthPerformanceSummaryPairs(rep, row)).toContainEqual(['Payable Days', '30 of 31']);

    // A day the rules do not judge (an exempt person) reads absent but is
    // nobody's call that it was: no cut either.
    const exempt = build({
      rulesFrom: '2026-08-01',
      dayStatusFor: (_u, date) => (date === '2026-08-03' ? status(date, 'WORKING') : null),
    });
    expect(exempt.rows[0]!.totals.absent).toBe(1);
    expect(exempt.rows[0]!.totals.chargedAbsent).toBe(0);
    expect(monthPerformanceSummaryPairs(exempt, exempt.rows[0]!)).toContainEqual(['Payable Days', '31 of 31']);

    const before = build({ dayStatusFor: (_u, date) => (date === '2026-08-03' ? status(date, 'WORKING') : null) });
    expect(before.rows[0]!.totals.absent).toBe(1);
    expect(monthPerformanceSummaryPairs(before, before.rows[0]!)).toContainEqual(['Payable Days', '31 of 31']);
  });

  it('falls back to the ledger balance without the walk, and says nothing with neither', () => {
    expect(monthPerformanceLeavePairs(build({ balanceFor: () => 2 }).rows[0]!)).toEqual([['Leave Balance', '2']]);
    expect(monthPerformanceLeavePairs(build({}).rows[0]!)).toEqual([]);
  });
});

describe('monthSheetResponse — the dashboard month sheet', () => {
  it('prints every cell exactly as the exported grid does', () => {
    const r = report({
      statuses: {
        '2026-08-03': status('2026-08-03', 'WORKING'),
        '2026-08-04': status('2026-08-04', 'WORKING'),
        '2026-08-15': status('2026-08-15', 'HOLIDAY', { label: 'Independence Day' }),
      },
      punches: { '2026-08-03': { in: '09:42', out: '18:10' } },
      tracked: { '2026-08-03': 455 },
    });
    const sheet = monthSheetResponse(r, () => 'MANAGER');
    const grid = monthPerformanceGridRows(r, r.rows[0]!);
    const row = sheet.rows[0]!;

    expect(sheet.dates.map((d) => String(d.day))).toEqual(grid[0]!.slice(1));
    expect(sheet.dates.map((d) => d.weekday)).toEqual(grid[1]!.slice(1));
    expect(row.days.map((d) => d.officeIn)).toEqual(grid[2]!.slice(1));
    expect(row.days.map((d) => d.officeOut)).toEqual(grid[3]!.slice(1));
    expect(row.days.map((d) => d.work)).toEqual(grid[4]!.slice(1));
    expect(row.days.map((d) => d.code)).toEqual(grid[5]!.slice(1));
    expect(row.counts).toEqual(monthPerformanceSummaryPairs(r, r.rows[0]!));
    expect(row.role).toBe('MANAGER');
    expect(row.days.find((d) => d.date === '2026-08-15')?.label).toBe('Independence Day');
  });
});
