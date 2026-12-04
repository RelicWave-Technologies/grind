import { describe, it, expect } from 'vitest';
import {
  projectBalance,
  accrualsDue,
  accrualSourceKey,
  birthdayAccrualsDue,
  birthdaySourceKey,
  consumptionSourceKey,
  reversalSourceKey,
  monthOf,
  nextMonth,
  firstOfMonth,
  openMonthCorrections,
  type LeaveLedgerEntry,
} from './ledger';

const POLICY = {
  monthlyAccrualDays: 1,
  accrueOnJoinMonth: true,
  carryForward: true,
  carryForwardCapDays: null,
};

describe('projectBalance — the statement is the answer', () => {
  it('sums an empty ledger to zero', () => {
    expect(projectBalance([]).balanceDays).toBe(0);
  });

  it('reproduces the worked example end to end', () => {
    const entries: LeaveLedgerEntry[] = [
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-01-01' },
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-02-01' },
      { kind: 'CONSUMPTION', days: -0.5, effectiveOn: '2026-02-14' },
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-03-01' },
      { kind: 'CONSUMPTION', days: -2, effectiveOn: '2026-03-10' },
      { kind: 'ADJUSTMENT', days: 1, effectiveOn: '2026-03-20', reason: 'comp for weekend release' },
      { kind: 'ADJUSTMENT', days: 0.5, effectiveOn: '2026-03-22', reason: 'leave cancelled' },
    ];
    const b = projectBalance(entries);
    expect(b.balanceDays).toBe(2);
    expect(b.accruedDays).toBe(3);
    expect(b.consumedDays).toBe(2.5);
    expect(b.adjustedDays).toBe(1.5);
  });

  it('carry-forward needs no code — nothing resets across a year end', () => {
    const entries: LeaveLedgerEntry[] = [
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-11-01' },
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-12-01' },
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2027-01-01' },
    ];
    expect(projectBalance(entries).balanceDays).toBe(3);
  });

  it('asOf makes a past month reproducible from today', () => {
    const entries: LeaveLedgerEntry[] = [
      { kind: 'ACCRUAL', days: 1, effectiveOn: '2026-08-01' },
      { kind: 'CONSUMPTION', days: -1, effectiveOn: '2026-09-05' },
    ];
    expect(projectBalance(entries, '2026-08-31').balanceDays).toBe(1);
    expect(projectBalance(entries).balanceDays).toBe(0);
  });

  it('an entry dated exactly on asOf is included', () => {
    const entries: LeaveLedgerEntry[] = [{ kind: 'ACCRUAL', days: 1, effectiveOn: '2026-08-31' }];
    expect(projectBalance(entries, '2026-08-31').balanceDays).toBe(1);
  });

  it('halves stay exact over many entries', () => {
    const entries: LeaveLedgerEntry[] = Array.from({ length: 21 }, () => ({
      kind: 'CONSUMPTION' as const,
      days: -0.5,
      effectiveOn: '2026-08-01',
    }));
    expect(projectBalance(entries).balanceDays).toBe(-10.5);
  });

  it('never reports a balance of negative zero', () => {
    // Negating zero gives -0, which compares unequal to 0 and reads as a bug to
    // anyone who sees it on their balance.
    const b = projectBalance([{ kind: 'CONSUMPTION', days: 0, effectiveOn: '2026-08-01' }]);
    expect(Object.is(b.consumedDays, -0)).toBe(false);
    expect(Object.is(projectBalance([]).balanceDays, -0)).toBe(false);
  });

  it('reports consumption as a positive number', () => {
    const b = projectBalance([{ kind: 'CONSUMPTION', days: -1.5, effectiveOn: '2026-08-01' }]);
    expect(b.consumedDays).toBe(1.5);
    expect(b.balanceDays).toBe(-1.5);
  });
});

describe('accrualsDue — a missed month self-heals', () => {
  it('derives one entry per month from joining to asOf', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-10', asOf: '2026-03-15', policy: POLICY });
    expect(due.map((d) => d.month)).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(due.every((d) => d.days === 1)).toBe(true);
  });

  it('dates each entry to the first of its month', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-10', asOf: '2026-02-01', policy: POLICY });
    expect(due.map((d) => d.effectiveOn)).toEqual(['2026-01-01', '2026-02-01']);
  });

  it('keys every entry so a retry collides instead of double-crediting', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-10', asOf: '2026-02-15', policy: POLICY });
    expect(due.map((d) => d.sourceKey)).toEqual(['accrual:u1:2026-01', 'accrual:u1:2026-02']);
    // Re-deriving is stable — that is what makes the upsert idempotent.
    const again = accrualsDue({ userId: 'u1', joinedOn: '2026-01-10', asOf: '2026-02-15', policy: POLICY });
    expect(again.map((d) => d.sourceKey)).toEqual(due.map((d) => d.sourceKey));
  });

  it('re-deriving after a gap fills the gap rather than skipping it', () => {
    // Simulate a cron that never ran for February.
    const written = new Set(['accrual:u1:2026-01', 'accrual:u1:2026-03']);
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-01', asOf: '2026-03-31', policy: POLICY });
    const missing = due.filter((d) => !written.has(d.sourceKey));
    expect(missing.map((d) => d.month)).toEqual(['2026-02']);
  });

  it('skips the joining month when policy says so', () => {
    const due = accrualsDue({
      userId: 'u1',
      joinedOn: '2026-01-28',
      asOf: '2026-03-01',
      policy: { ...POLICY, accrueOnJoinMonth: false },
    });
    expect(due.map((d) => d.month)).toEqual(['2026-02', '2026-03']);
  });

  it('accrues nothing before the join date', () => {
    expect(accrualsDue({ userId: 'u1', joinedOn: '2026-05-01', asOf: '2026-01-01', policy: POLICY })).toEqual([]);
  });

  it('accrues nothing when the grant is zero', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-01', asOf: '2026-12-31', policy: { ...POLICY, monthlyAccrualDays: 0 } });
    expect(due).toEqual([]);
  });

  it('supports a half-day monthly grant', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-01-01', asOf: '2026-02-01', policy: { ...POLICY, monthlyAccrualDays: 0.5 } });
    expect(due.map((d) => d.days)).toEqual([0.5, 0.5]);
    expect(projectBalance(due.map((d) => ({ kind: 'ACCRUAL' as const, days: d.days, effectiveOn: d.effectiveOn }))).balanceDays).toBe(1);
  });

  it('crosses a year boundary', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-11-01', asOf: '2027-01-01', policy: POLICY });
    expect(due.map((d) => d.month)).toEqual(['2026-11', '2026-12', '2027-01']);
  });
});

describe('source keys', () => {
  it('ties consumption to the request that caused it', () => {
    expect(consumptionSourceKey('req-1')).toBe('leave:req-1');
  });

  it('gives a reversal its own key so it cannot collide with the charge', () => {
    expect(reversalSourceKey('req-1')).not.toBe(consumptionSourceKey('req-1'));
  });

  it('accrual keys are per user per month', () => {
    expect(accrualSourceKey('u1', '2026-08')).toBe('accrual:u1:2026-08');
  });
});

describe('month helpers', () => {
  it('monthOf truncates a date', () => expect(monthOf('2026-08-17')).toBe('2026-08'));
  it('firstOfMonth expands a month', () => expect(firstOfMonth('2026-08')).toBe('2026-08-01'));
  it('nextMonth rolls a year', () => expect(nextMonth('2026-12')).toBe('2027-01'));
  it('nextMonth pads a single digit', () => expect(nextMonth('2026-08')).toBe('2026-09'));
});

describe('a workspace that starts counting partway through the year', () => {
  const policy = {
    monthlyAccrualDays: 1,
    accrueOnJoinMonth: true,
    carryForward: true,
    carryForwardCapDays: null,
    ledgerStartMonth: '2026-08',
  };

  it('accrues nothing for months before the start, however long ago they joined', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-03-10', asOf: '2026-09-15', policy });
    expect(due.map((d) => d.month)).toEqual(['2026-08', '2026-09']);
  });

  it('still starts at the joining month for somebody who joined after the start', () => {
    const due = accrualsDue({ userId: 'u1', joinedOn: '2026-09-04', asOf: '2026-09-15', policy });
    expect(due.map((d) => d.month)).toEqual(['2026-09']);
  });

  it('accrues from the joining month when no start is set', () => {
    const due = accrualsDue({
      userId: 'u1', joinedOn: '2026-06-10', asOf: '2026-08-15',
      policy: { ...policy, ledgerStartMonth: null },
    });
    expect(due.map((d) => d.month)).toEqual(['2026-06', '2026-07', '2026-08']);
  });

  it('leaves entries before the start out of the balance, without touching them', () => {
    const entries = [
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-07-01' },
      { kind: 'CONSUMPTION' as const, days: -2, effectiveOn: '2026-07-20' },
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-08-01' },
      { kind: 'CONSUMPTION' as const, days: -0.5, effectiveOn: '2026-08-14' },
    ];
    // Without the floor July's accrual and its bigger consumption both count.
    expect(projectBalance(entries).balanceDays).toBe(-0.5);
    // With it the balance opens at zero on 1 August: +1 accrued, 0.5 taken.
    const fromAugust = projectBalance(entries, undefined, '2026-08-01');
    expect(fromAugust.balanceDays).toBe(0.5);
    expect(fromAugust.accruedDays).toBe(1);
    expect(fromAugust.consumedDays).toBe(0.5);
  });

  it('applies the floor and the as-of cutoff together', () => {
    const entries = [
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-07-01' },
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-08-01' },
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-09-01' },
    ];
    expect(projectBalance(entries, '2026-08-31', '2026-08-01').balanceDays).toBe(1);
  });
});

describe('the birthday grant', () => {
  const base = {
    userId: 'u1',
    joinedOn: '2026-07-04',
    asOf: '2026-12-31',
    days: 1,
    ledgerStartMonth: '2026-08',
  };

  it('lands on the birthday itself, not the first of that month', () => {
    const due = birthdayAccrualsDue({ ...base, birthDate: '1996-09-22' });
    expect(due).toHaveLength(1);
    expect(due[0]!.effectiveOn).toBe('2026-09-22');
    expect(due[0]!.days).toBe(1);
    expect(due[0]!.sourceKey).toBe(birthdaySourceKey('u1', 2026));
  });

  it('grants nothing for a birthday before the month the company started counting', () => {
    // The 56 people whose birthday fell in the first half of the year.
    expect(birthdayAccrualsDue({ ...base, birthDate: '1996-03-14' })).toEqual([]);
    expect(birthdayAccrualsDue({ ...base, birthDate: '1996-07-31' })).toEqual([]);
    // The first day that does count.
    expect(birthdayAccrualsDue({ ...base, birthDate: '1996-08-01' })).toHaveLength(1);
  });

  it('does not pay a birthday that has not happened yet', () => {
    const due = birthdayAccrualsDue({ ...base, asOf: '2026-09-21', birthDate: '1996-09-22' });
    expect(due).toEqual([]);
    // And pays it on the day.
    expect(birthdayAccrualsDue({ ...base, asOf: '2026-09-22', birthDate: '1996-09-22' })).toHaveLength(1);
  });

  it('grants nothing for a birthday before the person arrived', () => {
    const due = birthdayAccrualsDue({
      ...base, joinedOn: '2026-10-01', birthDate: '1996-09-22',
    });
    expect(due).toEqual([]);
  });

  it('gives one a year, each with its own key', () => {
    const due = birthdayAccrualsDue({ ...base, asOf: '2028-12-31', birthDate: '1996-09-22' });
    expect(due.map((d) => d.effectiveOn)).toEqual(['2026-09-22', '2027-09-22', '2028-09-22']);
    expect(new Set(due.map((d) => d.sourceKey)).size).toBe(3);
  });

  it('keeps a 29 February birthday in February', () => {
    // 2027 has no 29th. Moving it to 1 March would file the day in the wrong
    // month on a report that is read by month.
    const due = birthdayAccrualsDue({
      ...base, joinedOn: '2026-01-01', ledgerStartMonth: '2026-01',
      asOf: '2028-12-31', birthDate: '2000-02-29',
    });
    expect(due.map((d) => d.effectiveOn)).toEqual(['2026-02-28', '2027-02-28', '2028-02-29']);
  });

  it('is off when the policy grants zero days, and when no birth date is known', () => {
    expect(birthdayAccrualsDue({ ...base, days: 0, birthDate: '1996-09-22' })).toEqual([]);
    expect(birthdayAccrualsDue({ ...base, birthDate: null })).toEqual([]);
  });

  it('counts toward the balance like any other accrual', () => {
    const entries = [
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-09-01' },
      { kind: 'ACCRUAL' as const, days: 1, effectiveOn: '2026-09-22' },
    ];
    expect(projectBalance(entries, undefined, '2026-08-01').balanceDays).toBe(2);
    // ...and is not yet in a balance taken before the birthday.
    expect(projectBalance(entries, '2026-09-21', '2026-08-01').balanceDays).toBe(1);
  });
});

describe('openMonthCorrections — this month follows the settings', () => {
  const due = (asOf: string, rate = 1, joinedOn = '2026-07-04') =>
    accrualsDue({ userId: 'u1', joinedOn, asOf, policy: { ...POLICY, monthlyAccrualDays: rate } });
  const credit = (id: string, month: string, days: number) => ({
    id, sourceKey: accrualSourceKey('u1', month), days, effectiveOn: `${month}-01`,
  });

  it('rewrites this month when the rate was raised after it was credited', () => {
    // The 1 Dec credit was written at 1; the rate became 2 on 2 Dec.
    const fix = openMonthCorrections({
      written: [credit('dec', '2026-12', 1)],
      due: due('2026-12-02', 2),
      openMonth: '2026-12',
    });
    expect(fix).toEqual({ update: [{ id: 'dec', days: 2, effectiveOn: '2026-12-01' }], remove: [] });
  });

  it('never touches a closed month, even at an old rate', () => {
    const fix = openMonthCorrections({
      written: [credit('nov', '2026-11', 1), credit('dec', '2026-12', 2)],
      due: due('2026-12-02', 2),
      openMonth: '2026-12',
    });
    expect(fix).toEqual({ update: [], remove: [] });
  });

  it('removes a credit dated after this month', () => {
    const fix = openMonthCorrections({
      written: [credit('dec', '2026-12', 1), credit('jan', '2027-01', 1)],
      due: due('2026-12-02'),
      openMonth: '2026-12',
    });
    expect(fix).toEqual({ update: [], remove: ['jan'] });
  });

  it('removes this month when the joining date moved past it', () => {
    const fix = openMonthCorrections({
      written: [credit('dec', '2026-12', 1)],
      due: due('2026-12-02', 1, '2027-01-05'),
      openMonth: '2026-12',
    });
    expect(fix.remove).toEqual(['dec']);
  });

  it('removes this month when the rate became zero', () => {
    const fix = openMonthCorrections({
      written: [credit('dec', '2026-12', 1)],
      due: due('2026-12-02', 0),
      openMonth: '2026-12',
    });
    expect(fix.remove).toEqual(['dec']);
  });

  it('moves a birthday corrected within this month, and drops one cleared', () => {
    const written = [{ id: 'b', sourceKey: birthdaySourceKey('u1', 2026), days: 1, effectiveOn: '2026-12-01' }];
    const moved = birthdayAccrualsDue({ userId: 'u1', birthDate: '1999-12-02', joinedOn: '2026-07-04', asOf: '2026-12-02', days: 1 });
    expect(openMonthCorrections({ written, due: moved, openMonth: '2026-12' }).update)
      .toEqual([{ id: 'b', days: 1, effectiveOn: '2026-12-02' }]);
    expect(openMonthCorrections({ written, due: [], openMonth: '2026-12' }).remove).toEqual(['b']);
  });

  it('leaves a birthday grant whose new date falls in a closed month', () => {
    const written = [{ id: 'b', sourceKey: birthdaySourceKey('u1', 2026), days: 1, effectiveOn: '2026-12-01' }];
    const movedBack = birthdayAccrualsDue({ userId: 'u1', birthDate: '1999-09-10', joinedOn: '2026-07-04', asOf: '2026-12-02', days: 1 });
    expect(openMonthCorrections({ written, due: movedBack, openMonth: '2026-12' })).toEqual({ update: [], remove: [] });
  });
});
