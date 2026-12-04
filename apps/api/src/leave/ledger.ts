import { roundToHalfDay, type LeaveLedgerKind } from '@grind/types';

/**
 * The paid-leave balance.
 *
 * A balance is never a number we decrement. It is the sum of an append-only
 * ledger, and that single decision buys most of what this feature needs:
 *
 *  - **Retries are no-ops.** Every entry carries a `sourceKey`; approving the
 *    same request twice writes the same key twice and the second write loses.
 *    A card clicked twice cannot silently cost someone a day.
 *  - **Cancellation is visible.** Giving a day back is a reversing entry with
 *    a reason, not an add-back nobody can audit.
 *  - **Carry-forward is not a feature.** It is what happens when nothing
 *    resets — the balance is simply the sum to date.
 *  - **"Why is mine 1.5?" is answerable.** The statement is the answer.
 *  - **A bug is fixed by recomputing**, not by guessing what the counter
 *    should have been.
 *
 * This module is pure. The projection below is the only place a balance is
 * ever produced, so there is exactly one definition of the number.
 */

export interface LeaveLedgerEntry {
  kind: LeaveLedgerKind;
  /** Signed days: +1 accrual, -0.5 consumption, ± adjustment. */
  days: number;
  /** Business date the entry counts from (YYYY-MM-DD). */
  effectiveOn: string;
  reason?: string | null;
}

export interface LeaveBalance {
  balanceDays: number;
  accruedDays: number;
  consumedDays: number;
  adjustedDays: number;
}

/**
 * Sum the ledger as of a date (inclusive). Entries dated after `asOf` are
 * ignored, which is what makes a month-end report reproducible: re-running
 * August's report in December must produce August's balance, not today's.
 */
export function projectBalance(
  entries: readonly LeaveLedgerEntry[],
  asOf?: string,
  /**
   * First date that counts, inclusive. Entries effective before it are left
   * out — the balance opens at zero on that day.
   *
   * This is how a company that starts keeping leave in Timo partway through
   * the year draws its line: the older rows stay in the ledger and stay
   * auditable, they simply are not part of the number anybody is owed.
   */
  since?: string,
): LeaveBalance {
  let accrued = 0;
  let consumed = 0;
  let adjusted = 0;

  for (const e of entries) {
    if (asOf && e.effectiveOn > asOf) continue;
    if (since && e.effectiveOn < since) continue;
    if (e.kind === 'ACCRUAL') accrued += e.days;
    else if (e.kind === 'CONSUMPTION') consumed += e.days;
    else adjusted += e.days;
  }

  // Round once, at the edge. Halves are exact in binary floating point, so this
  // is belt-and-braces against a bad input rather than a correction of drift.
  const balanceDays = roundToHalfDay(accrued + consumed + adjusted);
  return {
    balanceDays,
    accruedDays: roundToHalfDay(accrued),
    // Reported positive — "1.5 days consumed" reads better than "-1.5".
    consumedDays: roundToHalfDay(-consumed),
    adjustedDays: roundToHalfDay(adjusted),
  };
}

// ---------------------------------------------------------------------------
// Accrual
// ---------------------------------------------------------------------------

/**
 * Accrual is where this kind of feature quietly rots. A monthly cron that adds
 * +1 fails silently in both directions: miss a run and someone is short a day
 * forever, retry a run and someone gains one. Nobody notices for a year.
 *
 * So accrual is not an event we fire — it is a function of time that we
 * *materialise*. The entry for a month is keyed `accrual:<userId>:<YYYY-MM>`,
 * which makes writing it twice a no-op and lets a missed month be backfilled
 * later, correctly dated. Whether it runs on a schedule or lazily on read then
 * stops mattering, which is the point.
 */
export interface AccrualPolicy {
  monthlyAccrualDays: number;
  accrueOnJoinMonth: boolean;
  carryForward: boolean;
  carryForwardCapDays: number | null;
  /**
   * YYYY-MM before which nothing accrues. NULL accrues from the joining month.
   *
   * Without this a deleted back-month accrual simply reappears: `accrualsDue`
   * walks from `joinedOn` every time it runs, and the source key makes the
   * rewrite silent.
   */
  ledgerStartMonth?: string | null;
}

export interface AccrualDue {
  month: string; // YYYY-MM
  effectiveOn: string; // first of that month
  days: number;
  sourceKey: string;
}

/** `YYYY-MM` for a `YYYY-MM-DD`. */
export function monthOf(date: string): string {
  return date.slice(0, 7);
}

/** First calendar day of a `YYYY-MM`. */
export function firstOfMonth(month: string): string {
  return `${month}-01`;
}

/** Next `YYYY-MM` after the given one. */
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
  const nextY = m === 12 ? y! + 1 : y!;
  const nextM = m === 12 ? 1 : m! + 1;
  return `${String(nextY).padStart(4, '0')}-${String(nextM).padStart(2, '0')}`;
}

/**
 * Every accrual entry this person should have between joining and `asOf`,
 * whether or not it has been written yet. The caller upserts them by
 * `sourceKey`; already-present months collide and are skipped.
 *
 * Deriving the full set rather than "the one for this month" is what makes a
 * missed month self-heal — the next run notices the gap and fills it.
 */
export function accrualsDue(input: {
  userId: string;
  joinedOn: string; // YYYY-MM-DD
  asOf: string; // YYYY-MM-DD
  policy: AccrualPolicy;
}): AccrualDue[] {
  const { policy } = input;
  if (policy.monthlyAccrualDays <= 0) return [];
  if (input.asOf < input.joinedOn) return [];

  const joinMonth = monthOf(input.joinedOn);
  const lastMonth = monthOf(input.asOf);
  let month = policy.accrueOnJoinMonth ? joinMonth : nextMonth(joinMonth);
  // Nothing accrues before the month the company started counting.
  const floor = policy.ledgerStartMonth ?? null;
  if (floor && month < floor) month = floor;

  const out: AccrualDue[] = [];
  // 1200 months is 100 years — a backstop, never a real bound.
  for (let i = 0; i < 1200 && month <= lastMonth; i++) {
    out.push({
      month,
      effectiveOn: firstOfMonth(month),
      days: policy.monthlyAccrualDays,
      sourceKey: accrualSourceKey(input.userId, month),
    });
    month = nextMonth(month);
  }
  return out;
}

/** A credit already in the ledger, as `openMonthCorrections` needs it. */
export interface WrittenCredit {
  id: string;
  sourceKey: string;
  days: number;
  effectiveOn: string; // YYYY-MM-DD
}

/**
 * What to change so this month's credits say what the settings say *now*.
 *
 * Writing a credit once and never again is what keeps a retry from paying
 * twice — but it also froze the first answer. A person's rate raised on the
 * 2nd kept the month's credit at the old rate; a joining date moved past the
 * month, a deactivation or a birthday corrected left a credit nobody was owed.
 *
 * Only the month still running is rewritten. A month that has closed has been
 * reported and paid on; changing it silently would move a number people have
 * already acted on, so a correction there stays an admin adjustment.
 *
 *   - a credit dated after this month was never earned yet → removed,
 *   - a credit in this month that is no longer due → removed,
 *   - a credit in this month whose days or date moved → rewritten,
 *   - a credit whose grant now falls in a closed month (a birthday moved back
 *     to March) is left where it is: the year's grant was owed either way.
 *
 * `due` must be derived up to today, not up to whatever date a caller is
 * reading the balance at, or a read of last month would delete this one's.
 */
export function openMonthCorrections(input: {
  written: WrittenCredit[];
  due: AccrualDue[];
  openMonth: string; // YYYY-MM
}): { update: Array<{ id: string; days: number; effectiveOn: string }>; remove: string[] } {
  const dueByKey = new Map(input.due.map((d) => [d.sourceKey, d]));
  const update: Array<{ id: string; days: number; effectiveOn: string }> = [];
  const remove: string[] = [];
  for (const w of input.written) {
    const month = monthOf(w.effectiveOn);
    if (month < input.openMonth) continue;
    if (month > input.openMonth) {
      remove.push(w.id);
      continue;
    }
    const due = dueByKey.get(w.sourceKey);
    if (!due) {
      remove.push(w.id);
      continue;
    }
    if (monthOf(due.effectiveOn) !== input.openMonth) continue;
    if (due.days !== w.days || due.effectiveOn !== w.effectiveOn) {
      update.push({ id: w.id, days: due.days, effectiveOn: due.effectiveOn });
    }
  }
  return { update, remove };
}

/** The idempotency key that makes a retried accrual a no-op. */
export function accrualSourceKey(userId: string, month: string): string {
  return `accrual:${userId}:${month}`;
}

/** The idempotency key for a birthday grant. One per person per calendar year. */
export function birthdaySourceKey(userId: string, year: number): string {
  return `birthday:${userId}:${year}`;
}

/**
 * The birthday grants a person is owed and has not necessarily been given.
 *
 * One extra day in the year they have a birthday, credited **on the day
 * itself** rather than at the start of the month. Somebody checking their
 * balance on the 5th when their birthday is the 22nd has not had it yet, and
 * saying otherwise would be a number they cannot spend.
 *
 * Three things bound it, and all three are the same bounds the monthly accrual
 * respects:
 *
 *   - the workspace's `ledgerStartMonth`, so a company that starts counting in
 *     August does not retroactively owe the half of its people whose birthday
 *     was in March,
 *   - the person's own start, so a birthday before they arrived grants nothing,
 *   - `asOf`, so a birthday later this year is not paid early.
 */
export function birthdayAccrualsDue(input: {
  userId: string;
  /** YYYY-MM-DD, or null for somebody whose date of birth nobody recorded. */
  birthDate: string | null;
  joinedOn: string;
  asOf: string;
  days: number;
  ledgerStartMonth?: string | null;
}): AccrualDue[] {
  if (!input.birthDate || input.days <= 0) return [];

  const floor = [
    input.ledgerStartMonth ? firstOfMonth(input.ledgerStartMonth) : null,
    input.joinedOn,
  ].filter((d): d is string => d !== null).sort().pop()!;

  const firstYear = Number.parseInt(floor.slice(0, 4), 10);
  const lastYear = Number.parseInt(input.asOf.slice(0, 4), 10);
  if (!Number.isFinite(firstYear) || !Number.isFinite(lastYear)) return [];

  const out: AccrualDue[] = [];
  for (let year = firstYear; year <= lastYear; year++) {
    const on = birthdayInYear(input.birthDate, year);
    if (!on || on < floor || on > input.asOf) continue;
    out.push({
      month: monthOf(on),
      effectiveOn: on,
      days: input.days,
      sourceKey: birthdaySourceKey(input.userId, year),
    });
  }
  return out;
}

/**
 * A birth date's anniversary in a given year, as YYYY-MM-DD.
 *
 * 29 February falls on the 28th in the three years out of four that have no
 * 29th. Granting it on 1 March instead would move somebody's birthday into the
 * next month, and in a report that is filed by month, that is a visible lie.
 */
function birthdayInYear(birthDate: string, year: number): string | null {
  const [, mm, dd] = birthDate.split('-');
  if (!mm || !dd) return null;
  const month = Number.parseInt(mm, 10);
  const day = Number.parseInt(dd, 10);
  if (!month || !day) return null;
  const lastOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const safeDay = Math.min(day, lastOfMonth);
  return `${year}-${mm}-${String(safeDay).padStart(2, '0')}`;
}

/** The idempotency key tying a consumption entry to the request that caused it. */
export function consumptionSourceKey(requestId: string): string {
  return `leave:${requestId}`;
}

/** The key for the reversal written when an approved request is cancelled. */
export function reversalSourceKey(requestId: string): string {
  return `leave-reversal:${requestId}`;
}

