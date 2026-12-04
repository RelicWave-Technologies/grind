import { prisma, type Prisma } from '@grind/db';
import { dateKeyInTimeZone, roundToHalfDay, type LeaveRequestDto } from '@grind/types';
import { accrualsDue, birthdayAccrualsDue, firstOfMonth, monthOf, openMonthCorrections } from './ledger';
import { accrualStartDate, fromIsoDate, loadOrCreateLeavePolicy, toIsoDate } from './repository';

/**
 * Leave accrual and request serialisation.
 *
 * Requests themselves are applied and decided in Lark and mirrored in by
 * larkIngest; this module only keeps the ledger's accruals current and turns
 * stored requests into DTOs.
 */

type Tx = Prisma.TransactionClient;

// ---------------------------------------------------------------------------
// Accrual
// ---------------------------------------------------------------------------

/**
 * Materialise every accrual entry this person is owed up to `asOf`, and make
 * this month's credits match the current settings.
 *
 * Derived rather than fired: we compute the full set from the join date and
 * write the ones that are missing. A month the scheduler skipped is simply
 * written the next time anyone asks, correctly dated, and a month already
 * present collides on `sourceKey` and is skipped. That is why this can be
 * called on every balance read without fear.
 *
 * Skipping a present month also froze it, so the month still running is then
 * reconciled against what is due today (`openMonthCorrections`): a rate, a
 * joining date, a deactivation or a birthday changed this month shows this
 * month. Closed months are never rewritten.
 *
 * Nothing is written past today — a balance read at a future `asOf` used to
 * credit months nobody had worked yet — or past the day someone was
 * deactivated.
 */
export async function ensureAccruals(input: {
  workspaceId: string;
  userId: string;
  asOf: string;
  db?: Tx | typeof prisma;
  /** For tests: the instant "today" is taken from. */
  nowMs?: number;
}): Promise<number> {
  const db = input.db ?? prisma;
  const [user, policy] = await Promise.all([
    db.user.findUnique({
      where: { id: input.userId },
      select: {
        id: true, joinedOn: true, createdAt: true, deactivatedAt: true,
        leaveAccrualDaysOverride: true, birthDate: true,
        workspace: { select: { timezone: true } },
      },
    }),
    loadOrCreateLeavePolicy(input.workspaceId, db),
  ]);
  if (!user) return 0;

  const tz = user.workspace.timezone;
  const today = dateKeyInTimeZone(new Date(input.nowMs ?? Date.now()), tz);
  // The last day anything can be owed for: today, or the day they left.
  const lastOwed = user.deactivatedAt
    ? minDate(today, dateKeyInTimeZone(user.deactivatedAt, tz))
    : today;

  const joinedOn = accrualStartDate(user, tz);
  const derive = (asOf: string) => [
    ...accrualsDue({
      userId: input.userId,
      joinedOn,
      asOf,
      policy: {
        // The person's own rate wins; the workspace policy is the fallback.
        monthlyAccrualDays: user.leaveAccrualDaysOverride ?? policy.monthlyAccrualDays,
        accrueOnJoinMonth: policy.accrueOnJoinMonth,
        ledgerStartMonth: policy.ledgerStartMonth,
        carryForward: policy.carryForward,
        carryForwardCapDays: policy.carryForwardCapDays,
      },
    }).map((d) => ({ ...d, reason: `Monthly accrual ${d.month}` })),
    ...birthdayAccrualsDue({
      userId: input.userId,
      birthDate: user.birthDate ? toIsoDate(user.birthDate) : null,
      joinedOn,
      asOf,
      days: policy.birthdayLeaveDays,
      ledgerStartMonth: policy.ledgerStartMonth,
    }).map((d) => ({ ...d, reason: `Birthday ${d.effectiveOn}` })),
  ];

  const dueNow = derive(lastOwed);
  const until = minDate(input.asOf, lastOwed);
  const toCreate = until === lastOwed ? dueNow : derive(until);

  let changed = 0;
  if (toCreate.length > 0) {
    // skipDuplicates turns "already accrued" into a no-op at the database
    // level, which is the only place it can be enforced against concurrent
    // callers. Both kinds carry their own source key, so the two never collide.
    const created = await db.leaveLedgerEntry.createMany({
      data: toCreate.map((d) => ({
        workspaceId: input.workspaceId,
        userId: input.userId,
        kind: 'ACCRUAL' as const,
        days: d.days,
        effectiveOn: fromIsoDate(d.effectiveOn),
        sourceKey: d.sourceKey,
        reason: d.reason,
      })),
      skipDuplicates: true,
    });
    changed += created.count;
  }

  // This month and anything dated after it — the only credits that may move.
  const openMonth = monthOf(today);
  const written = await db.leaveLedgerEntry.findMany({
    where: {
      userId: input.userId,
      kind: 'ACCRUAL',
      effectiveOn: { gte: fromIsoDate(firstOfMonth(openMonth)) },
      OR: [{ sourceKey: { startsWith: 'accrual:' } }, { sourceKey: { startsWith: 'birthday:' } }],
    },
    select: { id: true, sourceKey: true, days: true, effectiveOn: true },
  });
  const fix = openMonthCorrections({
    written: written.map((w) => ({ ...w, effectiveOn: toIsoDate(w.effectiveOn) })),
    due: dueNow,
    openMonth,
  });
  for (const u of fix.update) {
    await db.leaveLedgerEntry.update({
      where: { id: u.id },
      data: { days: u.days, effectiveOn: fromIsoDate(u.effectiveOn) },
    });
  }
  if (fix.remove.length > 0) {
    await db.leaveLedgerEntry.deleteMany({ where: { id: { in: fix.remove } } });
  }
  return changed + fix.update.length + fix.remove.length;
}

/**
 * `ensureAccruals` for everyone still active in a workspace. Run by the
 * half-hourly sweep so a month's credit is in the ledger — and in the month
 * report — without anyone having to open a balance first.
 */
export async function ensureWorkspaceAccruals(workspaceId: string, nowMs = Date.now()): Promise<number> {
  const users = await prisma.user.findMany({
    where: { workspaceId, deactivatedAt: null },
    select: { id: true },
  });
  let changed = 0;
  for (const u of users) {
    changed += await ensureAccruals({ workspaceId, userId: u.id, asOf: '9999-12-31', nowMs });
  }
  return changed;
}

function minDate(a: string, b: string): string {
  return a < b ? a : b;
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

export const REQUEST_INCLUDE = {
  user: { select: { name: true, larkIdentity: { select: { openId: true } } } },
  decidedBy: { select: { name: true } },
} satisfies Prisma.LeaveRequestInclude;

type LeaveRequestRow = Prisma.LeaveRequestGetPayload<{ include: typeof REQUEST_INCLUDE }>;

export function toLeaveRequestDto(row: LeaveRequestRow): LeaveRequestDto {
  return {
    id: row.id,
    userId: row.userId,
    userName: row.user.name,
    kind: row.kind,
    startDate: toIsoDate(row.startDate),
    endDate: toIsoDate(row.endDate),
    portion: row.portion,
    chargedDays: roundToHalfDay(row.chargedDays),
    reason: row.reason,
    status: row.status,
    decisionSource: row.decisionSource,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decidedByName: row.decidedBy?.name ?? null,
    larkInstanceCode: row.larkInstanceCode,
    createdAt: row.createdAt.toISOString(),
  };
}
