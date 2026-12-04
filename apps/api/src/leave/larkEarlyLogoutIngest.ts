import { prisma } from '@grind/db';
import { dateKeyInTimeZone } from '@grind/types';
import { larkEarlyLogoutApprovalCode } from '../env';
import { logger } from '../logger';
import { requestRuleReconcile } from '../attendance/ruleScheduler';
import { hasLarkCredentials } from '../lark/config';
import { decisionFromLarkStatus, type ExternalDecision } from './approvalGateway';
import { INGEST_LOOKBACK_DAYS, larkGet, listLeaveInstanceCodes } from './larkIngest';
import { fromIsoDate } from './repository';

/**
 * Early log-out requests are decided in Lark, and Timo mirrors them — the same
 * one-way flow as leave and WFH (see `larkIngest.ts`, `larkWfhIngest.ts`),
 * against a third approval form.
 *
 * The "Early Log-Out Request" form is one `date` widget and a free-text
 * reason. The date's value is the start of that business day as an instant
 * (midnight IST reads `…T18:30:00Z` the day before), so it is read on the
 * workspace's calendar, never by slicing the string.
 *
 * Idempotent: `EarlyLogoutRequest.larkInstanceCode` is unique, so a re-ingest
 * updates — a request withdrawn or rejected after approval stops counting.
 */

const DEFAULT_EARLY_LOGOUT_INGEST_INTERVAL_MS = 10 * 60_000;

export interface LarkEarlyLogoutInstance {
  instanceCode: string;
  openId: string;
  decision: ExternalDecision;
  /** YYYY-MM-DD on the workspace's calendar. */
  date: string;
  reason: string;
  /** When it was submitted in Lark, epoch ms. */
  appliedAtMs: number | null;
}

interface EarlyLogoutIngestResult {
  seen: number;
  linked: number;
  unmatched: number;
}

/**
 * Read one instance body into our shape, or null when it has no readable date.
 * Pure — split from the fetch so the parsing is testable on its own.
 */
export function parseEarlyLogoutInstance(
  instanceCode: string,
  data: { status?: string; open_id?: string; user_id?: string; form?: string; start_time?: string },
  tz: string,
): LarkEarlyLogoutInstance | null {
  let dateValue: unknown = null;
  let reason = '';
  try {
    const form = JSON.parse(data.form ?? '[]') as Array<{ type?: string; name?: string; value?: unknown }>;
    dateValue = form.find((w) => w.type === 'date')?.value ?? null;
    const text = form.find((w) => w.type === 'input' || w.type === 'textarea');
    reason = typeof text?.value === 'string' ? text.value.trim() : '';
  } catch {
    dateValue = null;
  }
  const dateMs = Date.parse(String(dateValue ?? ''));
  if (!Number.isFinite(dateMs)) return null;

  const appliedAtMs = Number.parseInt(String(data.start_time ?? ''), 10);
  return {
    instanceCode,
    openId: String(data.open_id ?? data.user_id ?? ''),
    decision: decisionFromLarkStatus(data.status),
    date: dateKeyInTimeZone(dateMs, tz),
    reason,
    appliedAtMs: Number.isFinite(appliedAtMs) ? appliedAtMs : null,
  };
}

async function fetchInstanceBody(instanceCode: string): Promise<Record<string, string> | null> {
  const body = await larkGet(`/open-apis/approval/v4/instances/${encodeURIComponent(instanceCode)}?locale=en-US`);
  if (body.code !== 0) {
    logger.warn({ instanceCode, code: body.code, msg: body.msg }, 'lark early log-out instance unreadable');
    return null;
  }
  return (body.data ?? {}) as Record<string, string>;
}

function statusFor(decision: ExternalDecision): 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED' {
  if (decision === 'APPROVED' || decision === 'REJECTED' || decision === 'CANCELLED') return decision;
  return 'PENDING';
}

async function mirrorEarlyLogout(workspaceId: string, instance: LarkEarlyLogoutInstance): Promise<boolean> {
  const identity = await prisma.larkIdentity.findUnique({
    where: { openId: instance.openId },
    select: { userId: true, user: { select: { workspaceId: true } } },
  });
  if (!identity || identity.user.workspaceId !== workspaceId) return false;

  const fields = {
    date: fromIsoDate(instance.date),
    reason: instance.reason,
    status: statusFor(instance.decision),
    appliedAt: instance.appliedAtMs === null ? null : new Date(instance.appliedAtMs),
    larkSyncedAt: new Date(),
  };
  await prisma.earlyLogoutRequest.upsert({
    where: { larkInstanceCode: instance.instanceCode },
    create: {
      ...fields,
      workspaceId,
      userId: identity.userId,
      larkInstanceCode: instance.instanceCode,
      larkApprovalCode: larkEarlyLogoutApprovalCode() ?? null,
    },
    update: fields,
  });
  return true;
}

export async function ingestLarkEarlyLogoutOnce(input?: { lookbackDays?: number; now?: number }): Promise<EarlyLogoutIngestResult> {
  const empty: EarlyLogoutIngestResult = { seen: 0, linked: 0, unmatched: 0 };
  const approvalCode = larkEarlyLogoutApprovalCode();
  if (!approvalCode || !hasLarkCredentials()) return empty;

  const now = input?.now ?? Date.now();
  const fromMs = now - (input?.lookbackDays ?? INGEST_LOOKBACK_DAYS) * 24 * 60 * 60 * 1000;

  const workspaces = await prisma.workspace.findMany({ select: { id: true, timezone: true } });
  if (workspaces.length === 0) return empty;

  let codes: string[];
  try {
    codes = await listLeaveInstanceCodes({ approvalCode, fromMs, toMs: now });
  } catch (err) {
    logger.warn({ err: String(err) }, 'lark early log-out ingest could not list instances');
    return empty;
  }

  const result: EarlyLogoutIngestResult = { seen: codes.length, linked: 0, unmatched: 0 };
  const touched = new Set<string>();
  for (const code of codes) {
    let data: Record<string, string> | null;
    try {
      data = await fetchInstanceBody(code);
    } catch (err) {
      logger.warn({ err: String(err), code }, 'lark early log-out instance fetch failed');
      continue;
    }
    if (!data) continue;
    for (const ws of workspaces) {
      // Each workspace reads the date on its own calendar.
      const instance = parseEarlyLogoutInstance(code, data, ws.timezone);
      if (!instance) {
        logger.warn({ instanceCode: code }, 'lark early log-out instance has no readable date');
        break;
      }
      if (!instance.openId) break;
      if (await mirrorEarlyLogout(ws.id, instance)) {
        result.linked += 1;
        touched.add(ws.id);
        break;
      }
    }
  }
  // An approved early log-out changes how short its day is judged.
  for (const workspaceId of touched) requestRuleReconcile(workspaceId);
  result.unmatched = result.seen - result.linked;
  logger.info(result, 'lark early log-out ingested');
  return result;
}

let timer: NodeJS.Timeout | null = null;

export function startLarkEarlyLogoutIngest(intervalMs = DEFAULT_EARLY_LOGOUT_INGEST_INTERVAL_MS): void {
  if (timer || process.env.NODE_ENV === 'test') return;
  if (!larkEarlyLogoutApprovalCode() || !hasLarkCredentials()) {
    logger.info('lark early log-out ingest not started — no approval code configured');
    return;
  }
  const run = () => {
    ingestLarkEarlyLogoutOnce().catch((err) => {
      logger.error({ err: String(err) }, 'lark early log-out ingest crashed');
    });
  };
  // Once at boot, like WFH: the rules read it, and a report opened right after
  // a deploy must not judge a day with its approval not loaded yet.
  setTimeout(run, 30_000).unref?.();
  timer = setInterval(run, intervalMs);
  timer.unref?.();
  logger.info({ intervalMs }, 'lark early log-out ingest started');
}
