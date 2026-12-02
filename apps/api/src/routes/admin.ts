import { Router, type Request } from 'express';
import { prisma, type Prisma } from '@grind/db';
import { requireAccessToken } from '../middleware/auth';
import { readMemoScope } from '../lib/readMemo';
import { PERSON_FACETS_SELECT, personFacets } from '../lib/personFacets';
import { attachScope, requireAdmin, requireAnyCapability, requireCapability } from '../middleware/scope';
import { decideByUser } from '../lark/decideByUser';
import { triageRequest, type TriageResult } from '../ai/triage';
import { explainFlag } from '../ai/explainFlag';
import { deleteMember, planMemberDeletion } from '../admin/deleteMember';
import { logger } from '../logger';
import { resolveReportRange } from '../reports/member';
import { ensureAccruals, timesheetCalendarInputs } from '../leave';
import { loadAttendanceRuleContext } from '../attendance/ruleContext';
import { loadOverrideLookup } from '../reports/attendanceOverrides';
import {
  dateRange,
  timesheetMatrixFromBuckets,
  emptyTimesheetCell,
} from '../insights/timesheets';
import { countActivitySamplesByDay } from '../insights/sampleCounts';
import { localDayWindow } from '../insights/day';
import {
  countedMs,
  intersectIntervals,
  isCounted,
  isTracked as isTrackedPiece,
  mergeIntervals,
  unionMs,
} from '@grind/core';
import {
  loadTimeline,
  loadTimelineWindow,
  piecesForUser,
  type TimelineRowPiece,
} from '../time';
import { agentPresence, type AgentPresence } from '../agentPresence';
import { classifySyncHealth, SYNC_HEALTH_SELECT, type SyncHealthDto } from '../agent/syncHealth';
import {
  hasPermission,
  CreateApiTokenRequest,
  API_TOKEN_SCOPES,
  ATTENDANCE_RULE_LABEL,
  CreateShiftSchema,
  PatchShiftSchema,
  PatchTeamMemberSettingsRequest,
  IdleWarningSecondsSchema,
  ShiftScheduleSchema,
  WORKSPACE_POLICY_DEFAULTS,
  addDays,
  dateKeyInTimeZone,
  dateKeysBetween,
  isYmd,
  normalizeScreenshotIntervalMin,
  type ApiTokenDto,
  type AttendanceRuleVerdict,
  type MonitoringSettingsAuditDto,
  type PersonFacets,
  type TeamMemberSettingsDto,
  type TeamSettingsResponse,
  type ShiftDto,
  type ShiftSchedule,
} from '@grind/types';
import { generateApiToken } from '../lib/apiTokens';
import {
  monitoringRiskLevel,
  monitoringTimingChanged,
  normalizeAuditReason,
} from '../monitoringSettingsAudit';
import {
  addTeamManager,
  assignUserToTeam,
  deleteTeam,
  normalizeManagerIds,
  removeTeamManager,
  replaceTeamManagers,
  type OrgMutationResult,
} from '../org/teamManagers';
import { settleAccessRequestFromDashboard } from '../access/requests';

/**
 * Mounted under `/v1/admin`. Every route requires a valid access token and
 * the resolved scope (self / team / workspace). Routes are intentionally
 * scope-aware: a MEMBER hitting `/v1/admin/users` gets their own row;
 * a MANAGER gets their team; ADMIN gets the whole workspace.
 */
export const adminRouter = Router();
adminRouter.use(requireAccessToken, attachScope);

type ApiTokenRow = {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdBy: { id: string; name: string; email: string };
};

function serializeApiToken(token: ApiTokenRow): ApiTokenDto {
  const validScopes = new Set<string>(API_TOKEN_SCOPES);
  return {
    id: token.id,
    name: token.name,
    tokenPrefix: token.tokenPrefix,
    scopes: token.scopes.filter((scope): scope is ApiTokenDto['scopes'][number] =>
      validScopes.has(scope),
    ),
    createdBy: token.createdBy,
    createdAt: token.createdAt.toISOString(),
    lastUsedAt: token.lastUsedAt ? token.lastUsedAt.toISOString() : null,
    revokedAt: token.revokedAt ? token.revokedAt.toISOString() : null,
  };
}

interface UserListEntry {
  /** Date of birth, YYYY-MM-DD. Null for anyone but an admin — see the select. */
  birthDate: string | null;
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  role: 'ADMIN' | 'MANAGER' | 'MEMBER' | 'HR';
  activityRoleTitle: 'DEVELOPER' | 'DESIGNER' | 'SALES' | 'OTHER';
  teamId: string | null;
  /** The team's name, so any viewer can show and filter by it (not only admins with the team list). */
  teamName: string | null;
  /** The employer this person works for (EMIAC, MACOBS), when set. */
  unitId: string | null;
  unitName: string | null;
  managerId: string | null;
  managesTeamId: string | null;
  managesTeamName: string | null;
  shiftId: string | null;
  deactivatedAt: string | null;
  provisioningStatus: 'PENDING' | 'ACTIVE';
  createdAt: string;
  agentLastSeenAt: string | null;
  agentPresence: AgentPresence | null;
  agentState: 'IDLE' | 'RUNNING' | 'PAUSED_IDLE' | 'PAUSED_PERMISSION' | 'OFFLINE' | null;
  agentVersion: string | null;
  agentPlatform: string | null;
  agentScreenPermissionStatus: string | null;
  agentScreenCaptureHealth: string | null;
  agentScreenPermissionState: string | null;
  agentAccessibilityTrusted: boolean | null;
  agentAccessibilityReady: boolean | null;
  agentAccessibilityRecording: boolean | null;
  agentAccessibilityCapturing: boolean | null;
  agentAccessibilityHookRunning: boolean | null;
  agentPermissionsUpdatedAt: string | null;
  agentLaunchAtLoginState: string | null;
  agentLaunchOrigin: string | null;
  agentLaunchAtLoginUpdatedAt: string | null;
  idleWarningSeconds?: number | null;
  /**
   * Is this person's tracked time reaching the server? Managers (their team)
   * and admins only; null for a member's own row and for deactivated people.
   */
  sync: SyncHealthDto | null;
  /**
   * May the caller change this person's time, approvals and flags? Their own
   * scope's people — not everyone HR's People list shows her.
   */
  canEdit: boolean;
}

/**
 * GET /v1/admin/users — every user the caller is allowed to see, including
 * the caller themselves. Order: managers + admins first (for the dashboard
 * "People" table), then by name.
 *
 * Deactivated users are EXCLUDED by default (they're not in the scope's
 * userIds). ADMIN can pass ?includeDeactivated=true to see them — needed
 * so the dashboard can render the People list with a Reactivate button.
 */
adminRouter.get('/users', async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const managesPeople = hasPermission(req.scope.capabilities, 'people.manage');
    const includeDeactivated =
      managesPeople && req.query.includeDeactivated === 'true';
    const exposeAgentHealth = managesPeople;
    // Sync health is operational, not personal: whoever can see the person's
    // reports (a manager's team, an admin's workspace) sees whether their time
    // is arriving — per row below, since a People list can reach further.
    const exposeSyncHealth = req.scope.scope !== 'self';
    // ?status=pending → the admin "Needs setup" view (Lark-provisioned users
    // awaiting a team/role + activation).
    const pendingOnly = managesPeople && req.query.status === 'pending';

    // Whoever runs People (an admin, HR) lists the whole workspace — HR's
    // reports scope is only self or her team, but People is hers everywhere.
    const where = {
      ...(includeDeactivated
        ? { workspaceId: req.scope.workspaceId }
        : managesPeople
          ? { workspaceId: req.scope.workspaceId, deactivatedAt: null }
          : { id: { in: req.scope.userIds } }),
      ...(pendingOnly ? { provisioningStatus: 'PENDING' as const } : {}),
    };

    const users = await prisma.user.findMany({
      where,
      select: {
        ...SYNC_HEALTH_SELECT,
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        role: true,
        activityRoleTitle: true,
        teamId: true,
        team: { select: { name: true } },
        unitId: true,
        unit: { select: { name: true } },
        managerId: true,
        managedTeamAssignment: { select: { teamId: true, team: { select: { name: true } } } },
        shiftId: true,
        deactivatedAt: true,
        provisioningStatus: true,
        createdAt: true,
        agentLastSeenAt: true,
        agentState: true,
        agentVersion: true,
        agentPlatform: true,
        agentScreenPermissionStatus: true,
        agentScreenCaptureHealth: true,
        agentScreenPermissionState: true,
        agentAccessibilityTrusted: true,
        agentAccessibilityReady: true,
        agentAccessibilityRecording: true,
        agentAccessibilityCapturing: true,
        agentAccessibilityHookRunning: true,
        agentPermissionsUpdatedAt: true,
        agentLaunchAtLoginState: true,
        agentLaunchOrigin: true,
        agentLaunchAtLoginUpdatedAt: true,
        idleWarningSeconds: true,
        birthDate: true,
      },
      orderBy: [{ deactivatedAt: 'asc' }, { role: 'asc' }, { name: 'asc' }],
    });
    const presenceCheckedAt = new Date();
    const editable = new Set(req.scope.editUserIds);
    const readable = new Set(req.scope.userIds);
    const out: UserListEntry[] = users.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      avatarUrl: u.avatarUrl,
      role: u.role,
      activityRoleTitle: u.activityRoleTitle,
      teamId: u.teamId,
      teamName: u.team?.name ?? null,
      unitId: u.unitId,
      unitName: u.unit?.name ?? null,
      managerId: u.managerId,
      managesTeamId: u.managedTeamAssignment?.teamId ?? null,
      managesTeamName: u.managedTeamAssignment?.team.name ?? null,
      shiftId: u.shiftId,
      deactivatedAt: u.deactivatedAt ? u.deactivatedAt.toISOString() : null,
      provisioningStatus: u.provisioningStatus,
      createdAt: u.createdAt.toISOString(),
      // Personal data with no operational use, so it is gated the same way the
      // agent-health fields are: admins only. A DATE column carries no time, so
      // it is sliced rather than serialised as an instant.
      birthDate: exposeAgentHealth && u.birthDate ? u.birthDate.toISOString().slice(0, 10) : null,
      agentLastSeenAt: exposeAgentHealth && u.agentLastSeenAt ? u.agentLastSeenAt.toISOString() : null,
      agentPresence: exposeAgentHealth
        ? agentPresence(u.agentLastSeenAt, u.agentState, presenceCheckedAt)
        : null,
      agentState: exposeAgentHealth ? u.agentState : null,
      agentVersion: exposeAgentHealth ? u.agentVersion : null,
      agentPlatform: exposeAgentHealth ? u.agentPlatform : null,
      agentScreenPermissionStatus: exposeAgentHealth ? u.agentScreenPermissionStatus : null,
      agentScreenCaptureHealth: exposeAgentHealth ? u.agentScreenCaptureHealth : null,
      agentScreenPermissionState: exposeAgentHealth ? u.agentScreenPermissionState : null,
      agentAccessibilityTrusted: exposeAgentHealth ? u.agentAccessibilityTrusted : null,
      agentAccessibilityReady: exposeAgentHealth ? u.agentAccessibilityReady : null,
      agentAccessibilityRecording: exposeAgentHealth ? u.agentAccessibilityRecording : null,
      agentAccessibilityCapturing: exposeAgentHealth ? u.agentAccessibilityCapturing : null,
      agentAccessibilityHookRunning: exposeAgentHealth ? u.agentAccessibilityHookRunning : null,
      agentPermissionsUpdatedAt:
        exposeAgentHealth && u.agentPermissionsUpdatedAt
          ? u.agentPermissionsUpdatedAt.toISOString()
          : null,
      agentLaunchAtLoginState: exposeAgentHealth ? u.agentLaunchAtLoginState : null,
      agentLaunchOrigin: exposeAgentHealth ? u.agentLaunchOrigin : null,
      agentLaunchAtLoginUpdatedAt:
        exposeAgentHealth && u.agentLaunchAtLoginUpdatedAt
          ? u.agentLaunchAtLoginUpdatedAt.toISOString()
          : null,
      ...(exposeAgentHealth ? { idleWarningSeconds: u.idleWarningSeconds } : {}),
      // Only for people whose reports the caller reads: HR's People list
      // reaches further than her reports, and sync health is about their time.
      sync: exposeSyncHealth && u.deactivatedAt === null && readable.has(u.id) ? classifySyncHealth(u, presenceCheckedAt) : null,
      canEdit: editable.has(u.id),
    }));
    res.json({ users: out, scope: req.scope.scope });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/api-tokens', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const tokens = await prisma.apiToken.findMany({
      where: { workspaceId: req.scope.workspaceId },
      select: {
        id: true,
        name: true,
        tokenPrefix: true,
        scopes: true,
        createdAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: [{ revokedAt: 'asc' }, { createdAt: 'desc' }],
    });
    res.json({ tokens: tokens.map(serializeApiToken) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/api-tokens', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const parsed = CreateApiTokenRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });

    const generated = generateApiToken();
    const token = await prisma.apiToken.create({
      data: {
        workspaceId: req.scope.workspaceId,
        createdById: req.user.sub,
        name: parsed.data.name,
        scopes: [...new Set(parsed.data.scopes)],
        publicId: generated.publicId,
        tokenPrefix: generated.tokenPrefix,
        tokenHash: generated.tokenHash,
      },
      select: {
        id: true,
        name: true,
        tokenPrefix: true,
        scopes: true,
        createdAt: true,
        lastUsedAt: true,
        revokedAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.status(201).json({ apiToken: serializeApiToken(token), token: generated.rawToken });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/api-tokens/:id/revoke', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    await prisma.apiToken.updateMany({
      where: { id: req.params.id, workspaceId: req.scope.workspaceId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Team member tracking settings (MANAGER scoped, ADMIN workspace scoped)
// ============================================================================

type TeamSettingsUserRow = {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  role: 'ADMIN' | 'MANAGER' | 'MEMBER' | 'HR';
  teamId: string | null;
  managerId: string | null;
  shiftId: string | null;
  shiftAssignedAt: Date | null;
  // NULL = inherit the workspace policy default (resolved below).
  screenshotIntervalMin: number | null;
  idleThresholdMin: number | null;
  idleWarningSeconds: number | null;
  attendanceRuleMode: 'STANDARD' | 'REMOTE' | 'EXEMPT';
  leaveAccrualDaysOverride: number | null;
  unit: { id: string; name: string } | null;
  createdAt: Date;
  team: {
    id: string;
    name: string;
    managers: Array<{ user: { id: string; name: string; email: string; avatarUrl: string | null } }>;
  } | null;
};

/** Effective capture defaults for a workspace (per-member NULLs fall back here). */
type PolicyDefaults = { screenshotIntervalMin: number; idleThresholdMin: number };

/** The leave policy's monthly paid-leave rate — what a person without their own rate earns. */
async function loadPolicyAccrualDays(workspaceId: string): Promise<number> {
  const policy = await prisma.leavePolicy.findUnique({ where: { workspaceId }, select: { monthlyAccrualDays: true } });
  return policy?.monthlyAccrualDays ?? 1;
}

async function loadPolicyDefaults(workspaceId: string): Promise<PolicyDefaults> {
  const policy = await prisma.workspacePolicy.findUnique({
    where: { workspaceId },
    select: { defaultScreenshotIntervalMin: true, defaultIdleThresholdMin: true },
  });
  return {
    screenshotIntervalMin: normalizeScreenshotIntervalMin(
      policy?.defaultScreenshotIntervalMin,
      WORKSPACE_POLICY_DEFAULTS.defaultScreenshotIntervalMin,
    ),
    idleThresholdMin: policy?.defaultIdleThresholdMin ?? WORKSPACE_POLICY_DEFAULTS.defaultIdleThresholdMin,
  };
}

function serializeTeamSettingsMember(
  user: TeamSettingsUserRow,
  manager: { id: string; name: string; email: string; avatarUrl: string | null } | null,
  defaults: PolicyDefaults,
  exposeIdleWarning: boolean,
  policyAccrualDays: number,
): TeamMemberSettingsDto {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    role: user.role,
    team: user.team ? { id: user.team.id, name: user.team.name } : null,
    manager,
    shiftId: user.shiftId,
    shiftAssignedAt: user.shiftAssignedAt ? user.shiftAssignedAt.toISOString() : null,
    // Resolved effective values: per-member override → policy default.
    screenshotIntervalMin: normalizeScreenshotIntervalMin(user.screenshotIntervalMin, defaults.screenshotIntervalMin),
    idleThresholdMin: user.idleThresholdMin ?? defaults.idleThresholdMin,
    idleWarningSeconds: exposeIdleWarning ? user.idleWarningSeconds : null,
    attendanceRuleMode: user.attendanceRuleMode,
    unit: user.unit,
    leaveAccrualDays: user.leaveAccrualDaysOverride,
    effectiveLeaveAccrualDays: user.leaveAccrualDaysOverride ?? policyAccrualDays,
    createdAt: user.createdAt.toISOString(),
  };
}

async function loadTeamSettingsMembers(userIds: string[], exposeIdleWarning = false): Promise<TeamMemberSettingsDto[]> {
  if (userIds.length === 0) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: userIds }, deactivatedAt: null },
    select: {
      id: true,
      email: true,
      name: true,
      avatarUrl: true,
      role: true,
      teamId: true,
      managerId: true,
      shiftId: true,
      shiftAssignedAt: true,
      screenshotIntervalMin: true,
      idleThresholdMin: true,
      idleWarningSeconds: true,
      attendanceRuleMode: true,
      leaveAccrualDaysOverride: true,
      unit: { select: { id: true, name: true } },
      createdAt: true,
      workspaceId: true,
      team: {
        select: {
          id: true,
          name: true,
          managers: {
            orderBy: { createdAt: 'asc' },
            select: { user: { select: { id: true, name: true, email: true, avatarUrl: true } } },
          },
        },
      },
    },
    orderBy: [{ teamId: 'asc' }, { role: 'asc' }, { name: 'asc' }],
  });

  // All members share one workspace (scope is workspace-bounded); resolve its
  // policy defaults once so per-member NULL overrides fall back to them.
  const workspaceId = users[0]?.workspaceId;
  const [defaults, policyAccrualDays] = workspaceId
    ? await Promise.all([loadPolicyDefaults(workspaceId), loadPolicyAccrualDays(workspaceId)])
    : [{
        screenshotIntervalMin: WORKSPACE_POLICY_DEFAULTS.defaultScreenshotIntervalMin,
        idleThresholdMin: WORKSPACE_POLICY_DEFAULTS.defaultIdleThresholdMin,
      }, 1];

  return users.map((u) =>
    serializeTeamSettingsMember(
      u,
      u.team?.managers.find((m) => m.user.id !== u.id)?.user ?? u.team?.managers[0]?.user ?? null,
      defaults,
      exposeIdleWarning,
      policyAccrualDays,
    ),
  );
}

/** Whose capture settings the caller may change — HR only her own team's, never the workspace she reads. */
function scopedTeamSettingIds(req: Request): string[] {
  if (!req.scope || !req.user) return [];
  return req.scope.editUserIds;
}

adminRouter.get('/team-member-settings', requireCapability('team.settings.manage'), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const [members, shifts, units] = await Promise.all([
      loadTeamSettingsMembers(scopedTeamSettingIds(req), req.scope.isAdmin),
      prisma.shift.findMany({
        where: { workspaceId: req.scope.workspaceId },
        include: { members: { select: { id: true } } },
        orderBy: { name: 'asc' },
      }),
      prisma.unit.findMany({
        where: { workspaceId: req.scope.workspaceId },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    const response: TeamSettingsResponse = {
      scope: req.scope.isAdmin ? 'workspace' : 'team',
      members,
      shifts: shifts.map(serializeShift),
      units,
    };
    res.json(response);
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/team-member-settings/:id', requireCapability('team.settings.manage'), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    if (!scopedTeamSettingIds(req).includes(id)) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (!req.scope.isAdmin && id === req.user.sub) {
      return res.status(403).json({ error: 'self_settings_forbidden' });
    }

    const parsed = PatchTeamMemberSettingsRequest.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', detail: parsed.error.format() });
    }
    if (!req.scope.isAdmin && parsed.data.idleWarningSeconds !== undefined) {
      return res.status(403).json({ error: 'admin_required_for_idle_warning' });
    }
    // Remote / outside the rules changes what a person is paid, so it is an
    // admin's call, like the leave settings it used to sit beside.
    if (!req.scope.isAdmin && parsed.data.attendanceRuleMode !== undefined) {
      return res.status(403).json({ error: 'admin_required_for_attendance_rule_mode' });
    }
    // The employer and the leave rate are payroll facts, so they are an admin's too.
    if (!req.scope.isAdmin && (parsed.data.unitId !== undefined || parsed.data.leaveAccrualDays !== undefined)) {
      return res.status(403).json({ error: 'admin_required_for_unit_or_leave_rate' });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        workspaceId: true,
        teamId: true,
        shiftId: true,
        screenshotIntervalMin: true,
        idleThresholdMin: true,
        idleWarningSeconds: true,
        provisioningStatus: true,
        deactivatedAt: true,
      },
    });
    if (!existing || existing.workspaceId !== req.scope.workspaceId || existing.deactivatedAt) {
      return res.status(404).json({ error: 'not_found' });
    }

    const defaults = await loadPolicyDefaults(req.scope.workspaceId);
    const previousTiming = {
      screenshotIntervalMin: existing.screenshotIntervalMin ?? defaults.screenshotIntervalMin,
      idleThresholdMin: existing.idleThresholdMin ?? defaults.idleThresholdMin,
    };
    const nextTiming = {
      screenshotIntervalMin:
        parsed.data.screenshotIntervalMin !== undefined
          ? parsed.data.screenshotIntervalMin ?? defaults.screenshotIntervalMin
          : previousTiming.screenshotIntervalMin,
      idleThresholdMin:
        parsed.data.idleThresholdMin !== undefined
          ? parsed.data.idleThresholdMin ?? defaults.idleThresholdMin
          : previousTiming.idleThresholdMin,
    };
    const nextIdleWarningSeconds =
      parsed.data.idleWarningSeconds !== undefined
        ? parsed.data.idleWarningSeconds
        : existing.idleWarningSeconds;
    if (nextIdleWarningSeconds != null && nextIdleWarningSeconds >= nextTiming.idleThresholdMin * 60) {
      return res.status(400).json({ error: 'idle_warning_requires_higher_threshold' });
    }
    const timingChanged = monitoringTimingChanged(previousTiming, nextTiming);
    const idleWarningChanged = nextIdleWarningSeconds !== existing.idleWarningSeconds;
    const riskLevel = monitoringRiskLevel(nextTiming);
    const auditReason = normalizeAuditReason(parsed.data.auditReason);
    if (timingChanged && riskLevel === 'HIGH' && !auditReason) {
      return res.status(400).json({ error: 'missing_monitoring_audit_reason' });
    }

    const data: {
      shiftId?: string | null;
      shiftAssignedAt?: Date | null;
      // null clears the per-member override → inherit policy.
      screenshotIntervalMin?: number | null;
      idleThresholdMin?: number | null;
      idleWarningSeconds?: number | null;
      attendanceRuleMode?: 'STANDARD' | 'REMOTE' | 'EXEMPT';
      unitId?: string | null;
      leaveAccrualDaysOverride?: number | null;
      provisioningStatus?: 'ACTIVE';
    } = {};
    let shiftAssignment:
      | {
          effectiveFrom: Date;
          shiftId: string | null;
          shiftNameSnapshot: string | null;
          scheduleSnapshot: Prisma.InputJsonValue | null;
          bufferMinSnapshot: number | null;
        }
      | null = null;

    if (parsed.data.screenshotIntervalMin !== undefined) {
      data.screenshotIntervalMin = parsed.data.screenshotIntervalMin;
    }
    if (parsed.data.idleThresholdMin !== undefined) {
      data.idleThresholdMin = parsed.data.idleThresholdMin;
    }
    if (parsed.data.idleWarningSeconds !== undefined) {
      data.idleWarningSeconds = parsed.data.idleWarningSeconds;
    }
    if (parsed.data.attendanceRuleMode !== undefined) {
      data.attendanceRuleMode = parsed.data.attendanceRuleMode;
    }
    if (parsed.data.unitId !== undefined) {
      if (parsed.data.unitId !== null) {
        const unit = await prisma.unit.findUnique({ where: { id: parsed.data.unitId }, select: { workspaceId: true } });
        if (!unit || unit.workspaceId !== req.scope.workspaceId) {
          return res.status(400).json({ error: 'unit_out_of_workspace' });
        }
      }
      data.unitId = parsed.data.unitId;
    }
    if (parsed.data.leaveAccrualDays !== undefined) {
      data.leaveAccrualDaysOverride = parsed.data.leaveAccrualDays;
    }
    if ('shiftId' in parsed.data) {
      const raw = parsed.data.shiftId;
      const effectiveFrom = new Date();
      if (raw === null || raw === '') {
        if (existing.shiftId !== null) {
          data.shiftId = null;
          data.shiftAssignedAt = null;
          shiftAssignment = {
            effectiveFrom,
            shiftId: null,
            shiftNameSnapshot: null,
            scheduleSnapshot: null,
            bufferMinSnapshot: null,
          };
        }
      } else if (typeof raw === 'string') {
        const s = await prisma.shift.findUnique({
          where: { id: raw },
          select: { workspaceId: true, name: true, schedule: true, bufferMin: true },
        });
        if (!s || s.workspaceId !== req.scope.workspaceId) {
          return res.status(400).json({ error: 'shift_out_of_workspace' });
        }
        if (existing.shiftId !== raw) {
          data.shiftId = raw;
          data.shiftAssignedAt = effectiveFrom;
          shiftAssignment = {
            effectiveFrom,
            shiftId: raw,
            shiftNameSnapshot: s.name,
            scheduleSnapshot: s.schedule,
            bufferMinSnapshot: s.bufferMin,
          };
        }
      }
    }

    if (
      req.scope.isAdmin &&
      existing.provisioningStatus === 'PENDING' &&
      hasCompletedMemberSetup({
        teamId: existing.teamId,
        shiftId: data.shiftId !== undefined ? data.shiftId : existing.shiftId,
      })
    ) {
      data.provisioningStatus = 'ACTIVE';
    }

    if (Object.keys(data).length > 0) {
      await prisma.$transaction(async (tx) => {
        if (shiftAssignment) {
          await tx.shiftAssignment.updateMany({
            where: { userId: id, effectiveTo: null },
            data: { effectiveTo: shiftAssignment.effectiveFrom },
          });
          await tx.shiftAssignment.create({
            data: {
              userId: id,
              shiftId: shiftAssignment.shiftId,
              effectiveFrom: shiftAssignment.effectiveFrom,
              shiftNameSnapshot: shiftAssignment.shiftNameSnapshot,
              bufferMinSnapshot: shiftAssignment.bufferMinSnapshot,
              ...(shiftAssignment.scheduleSnapshot === null ? {} : { scheduleSnapshot: shiftAssignment.scheduleSnapshot }),
            },
          });
        }
        await tx.user.update({ where: { id }, data });
        if (data.provisioningStatus === 'ACTIVE') {
          await settleAccessRequestFromDashboard(tx, { userId: id, decision: 'APPROVED', decidedById: req.user!.sub });
        }
        if (timingChanged || idleWarningChanged) {
          await tx.monitoringSettingsAudit.create({
            data: {
              workspaceId: req.scope!.workspaceId,
              actorId: req.user!.sub,
              targetUserId: id,
              scope: 'MEMBER_OVERRIDE',
              previousScreenshotIntervalMin: previousTiming.screenshotIntervalMin,
              previousIdleThresholdMin: previousTiming.idleThresholdMin,
              previousIdleWarningSeconds: existing.idleWarningSeconds,
              nextScreenshotIntervalMin: nextTiming.screenshotIntervalMin,
              nextIdleThresholdMin: nextTiming.idleThresholdMin,
              nextIdleWarningSeconds,
              riskLevel,
              reason: auditReason,
            },
          });
        }
      });
    }

    // A new rate can make months newly due; write them now so the balance
    // shown next reflects it.
    if (data.leaveAccrualDaysOverride !== undefined) {
      await ensureAccruals({
        workspaceId: req.scope.workspaceId,
        userId: id,
        asOf: dateKeyInTimeZone(Date.now(), req.scope.workspaceTimezone),
      });
    }

    const [member] = await loadTeamSettingsMembers([id], req.scope.isAdmin);
    if (!member) return res.status(404).json({ error: 'not_found' });
    res.json(member);
  } catch (err) {
    next(err);
  }
});

type MonitoringSettingsAuditRow = {
  id: string;
  scope: 'WORKSPACE_POLICY' | 'MEMBER_OVERRIDE';
  riskLevel: 'NORMAL' | 'CAUTION' | 'HIGH';
  previousScreenshotIntervalMin: number | null;
  previousIdleThresholdMin: number | null;
  previousIdleWarningSeconds: number | null;
  nextScreenshotIntervalMin: number | null;
  nextIdleThresholdMin: number | null;
  nextIdleWarningSeconds: number | null;
  reason: string | null;
  createdAt: Date;
  actor: { id: string; name: string; email: string } | null;
  targetUser: { id: string; name: string; email: string } | null;
};

function serializeMonitoringSettingsAudit(row: MonitoringSettingsAuditRow): MonitoringSettingsAuditDto {
  return {
    id: row.id,
    scope: row.scope,
    riskLevel: row.riskLevel,
    actor: row.actor,
    targetUser: row.targetUser,
    previousScreenshotIntervalMin: row.previousScreenshotIntervalMin,
    previousIdleThresholdMin: row.previousIdleThresholdMin,
    previousIdleWarningSeconds: row.previousIdleWarningSeconds,
    nextScreenshotIntervalMin: row.nextScreenshotIntervalMin,
    nextIdleThresholdMin: row.nextIdleThresholdMin,
    nextIdleWarningSeconds: row.nextIdleWarningSeconds,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
  };
}

adminRouter.get('/monitoring-settings-audits', requireCapability('policy.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const rawLimit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 100;
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 100;
    const rows = await prisma.monitoringSettingsAudit.findMany({
      where: { workspaceId: req.scope.workspaceId },
      include: {
        actor: { select: { id: true, name: true, email: true } },
        targetUser: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    res.json({ audits: rows.map(serializeMonitoringSettingsAudit) });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Manual-time approvals queue (MANAGER and above)
// ============================================================================

interface MtrListEntry {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  version: number;
  larkDeliveryStatus: 'none' | 'queued' | 'sent' | 'retrying' | 'failed';
  latestLarkMessageStatus: string | null;
  requestedStart: string;
  requestedEnd: string;
  reason: string;
  larkTaskGuid: string | null;
  taskSummary: string | null;
  decidedAt: string | null;
  decidedReason: string | null;
  createdAt: string;
  user: { id: string; name: string; email: string } & PersonFacets;
  approver: { id: string; name: string; email: string } | null;
  /** AI-assist verdict + reasons (PENDING only — set to null otherwise). */
  triage: TriageResult | null;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Per-user 30-day approval / rejection / daily-average context. The average is
 * counted time from the shared timeline — idle never counts, overlaps count
 * once, invalidated time is excluded — the same figure the reports show.
 */
/**
 * Approval + rejection counts over the last 30 days (Prisma's groupBy returns
 * one row per (userId, status) combo). Read in the same round as the triage
 * timeline.
 */
async function loadTriageDecisionCounts(userIds: string[], now: number) {
  if (userIds.length === 0) return [];
  return prisma.manualTimeRequest.groupBy({
    by: ['userId', 'status'],
    where: { userId: { in: userIds }, createdAt: { gte: new Date(now - THIRTY_DAYS_MS) } },
    _count: { _all: true },
  });
}

function buildTriageContextByUser(
  userIds: string[],
  now: number,
  pieces: readonly TimelineRowPiece[],
  counts: Awaited<ReturnType<typeof loadTriageDecisionCounts>>,
) {
  if (userIds.length === 0) {
    return new Map<string, { avgDailyTotalMs: number; approved: number; rejected: number }>();
  }
  const since = new Date(now - THIRTY_DAYS_MS);

  const window = { start: since.getTime(), end: now };
  const out = new Map<string, { avgDailyTotalMs: number; approved: number; rejected: number }>();
  for (const uid of userIds) {
    const total = countedMs(piecesForUser(pieces, uid), window);
    const approved = counts
      .filter((c) => c.userId === uid && c.status === 'APPROVED')
      .reduce((n, c) => n + c._count._all, 0);
    const rejected = counts
      .filter((c) => c.userId === uid && c.status === 'REJECTED')
      .reduce((n, c) => n + c._count._all, 0);
    out.set(uid, {
      avgDailyTotalMs: total / 30,
      approved,
      rejected,
    });
  }
  return out;
}

/**
 * Per-request "same-day tracked total + closest tracked edge", read from the
 * user's resolved timeline (agent-tracked work and meetings, not invalidated).
 */
function adjacencyFor(
  pieces: readonly TimelineRowPiece[],
  userId: string,
  reqStart: number,
  reqEnd: number,
  dayStart: number,
  dayEnd: number,
): { autoTrackedSameDayMs: number; closestAutoEdgeMs: number } {
  let same = 0;
  let closest = Number.POSITIVE_INFINITY;
  for (const p of pieces) {
    if (p.userId !== userId || !isTrackedPiece(p)) continue;
    const a = Math.max(dayStart, p.start);
    const b = Math.min(dayEnd, p.end);
    if (b > a) same += b - a;
    // Distance from this stretch to the request window (0 if overlapping).
    if (p.end < reqStart) closest = Math.min(closest, reqStart - p.end);
    else if (p.start > reqEnd) closest = Math.min(closest, p.start - reqEnd);
    else closest = 0;
  }
  return {
    autoTrackedSameDayMs: same,
    closestAutoEdgeMs: Number.isFinite(closest) ? closest : 24 * 60 * 60 * 1000,
  };
}

/**
 * GET /v1/admin/manual-time-requests
 *
 * Scoped queue of manual-time requests. MANAGER sees their team members';
 * ADMIN sees the whole workspace; MEMBERs get 403 (they have their
 * own self-view via /v1/time-requests).
 *
 * Filters:
 *   ?status=PENDING (default) — also accepts APPROVED, REJECTED, CANCELLED, ALL
 *
 * ## What the date range means
 *
 * A request is in range when ANY of three things falls inside it: the time it
 * claims, the moment it was raised, or the moment it was decided.
 *
 * Matching only the claimed window — which is what this did — hides most of a
 * manager's actual work. People routinely claim time from days or weeks back:
 * in this workspace 41% of requests claim time more than a day from when they
 * were submitted. The visible consequence was that rejecting a request for old
 * time made the row vanish on the spot, because its claimed window sat outside
 * the range the manager was looking at.
 *
 * ## Why pending is fetched separately
 *
 * Pending requests are the work; everything else is history. They are returned
 * in full and oldest-first, so the ones that have waited longest are at the top
 * and none can be pushed out by decided rows. History is capped and newest
 * first, and `truncated` says so rather than leaving the caller to assume they
 * have everything — a single `take` over the combined set silently dropped 107
 * of 124 pending requests behind two thousand approved ones.
 */
/**
 * How much decided history one response carries. Pending is never capped. A
 * date range already bounds the read (a busy month is about 2,000 decisions),
 * so its cap is only a safety net; without a range the read is all history
 * and stays a short page.
 */
const DECIDED_PAGE_SIZE = 200;
/** Who has an approvals queue: managers, admins, and HR for the team she manages. */
const APPROVAL_DECIDERS = ['approvals.team.decide', 'approvals.workspace.decide'] as const;
const DECIDED_RANGED_MAX = 5_000;

adminRouter.get('/manual-time-requests', requireAnyCapability(APPROVAL_DECIDERS), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const hasRange = req.query.from !== undefined || req.query.to !== undefined || req.query.tz !== undefined;
    const range = hasRange ? resolveReportRange(req.query as Record<string, unknown>, req.scope.workspaceTimezone) : null;
    if (range && 'error' in range) {
      return res.status(range.status).json({ error: range.error, ...(range.extras ?? {}) });
    }
    const statusParam = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'PENDING';
    const validStatuses = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
    if (statusParam !== 'ALL' && !(validStatuses as readonly string[]).includes(statusParam)) {
      return res.status(400).json({ error: 'invalid_status' });
    }

    // In range if the claimed time overlaps it, OR it was raised in it, OR it
    // was decided in it. See the route comment for why all three are needed.
    const inRange: Prisma.ManualTimeRequestWhereInput = range && !('error' in range)
      ? {
          OR: [
            { requestedStart: { lt: range.rangeEnd }, requestedEnd: { gt: range.rangeStart } },
            { createdAt: { gte: range.rangeStart, lt: range.rangeEnd } },
            { decidedAt: { gte: range.rangeStart, lt: range.rangeEnd } },
          ],
        }
      : {};
    // The queue is what the caller may decide — HR only her own team's requests.
    const scoped: Prisma.ManualTimeRequestWhereInput = { userId: { in: req.scope.editUserIds }, ...inRange };

    const include = {
      user: { select: { id: true, name: true, email: true, ...PERSON_FACETS_SELECT } },
      approver: { select: { id: true, name: true, email: true } },
      larkMessages: { select: { status: true, attempts: true, version: true, createdAt: true } },
    } as const;

    const wantsPending = statusParam === 'ALL' || statusParam === 'PENDING';
    const wantsDecided = statusParam !== 'PENDING';

    // Pending is the queue: never capped, longest-waiting first, and never
    // hidden by the date range. A request left waiting two months is the one
    // that most needs a decision, and a range that ends last week used to put
    // it out of sight while the overview still counted it as stuck.
    // History: capped, newest first. Read alongside the queue.
    const decidedStatuses = statusParam === 'ALL'
      ? (['APPROVED', 'REJECTED', 'CANCELLED'] as const)
      : ([statusParam] as unknown as readonly (typeof validStatuses)[number][]);
    const decidedCap = range ? DECIDED_RANGED_MAX : DECIDED_PAGE_SIZE;
    const [pendingRowsAll, decidedRows] = await Promise.all([
      wantsPending
        ? prisma.manualTimeRequest.findMany({
            where: { userId: { in: req.scope.editUserIds }, status: 'PENDING' },
            include,
            orderBy: [{ createdAt: 'asc' }],
          })
        : [],
      wantsDecided
        ? prisma.manualTimeRequest.findMany({
            where: { ...scoped, status: { in: [...decidedStatuses] } },
            include,
            orderBy: [{ createdAt: 'desc' }],
            take: decidedCap + 1,
          })
        : [],
    ]);
    const truncated = decidedRows.length > decidedCap;
    const rows = [...pendingRowsAll, ...decidedRows.slice(0, decidedCap)];
    // Triage enrichment for PENDING rows only (decided rows already have
    // a verdict). Skips entirely if there are no PENDING rows — keeps
    // historical / decided-only queries cheap.
    const pendingRows = rows.filter((r) => r.status === 'PENDING');
    let triageByRequest: Map<string, TriageResult> | null = null;
    if (pendingRows.length > 0) {
      const now = Date.now();
      const userIds = Array.from(new Set(pendingRows.map((r) => r.userId)));
      const tz = req.scope.workspaceTimezone;
      const dayOf = (at: Date) => localDayWindow(dateKeyInTimeZone(at, tz), tz);
      // One timeline read covers the 30-day average and every pending day.
      const earliest = pendingRows.reduce(
        (min, r) => Math.min(min, dayOf(r.requestedStart)?.start.getTime() ?? r.requestedStart.getTime()),
        now - THIRTY_DAYS_MS,
      );
      const latest = pendingRows.reduce(
        (max, r) => Math.max(max, dayOf(r.requestedStart)?.end.getTime() ?? r.requestedEnd.getTime()),
        now,
      );
      const [triageTimeline, decisionCounts] = await Promise.all([
        loadTimelineWindow({
          userIds,
          start: new Date(earliest),
          end: new Date(latest),
          now: new Date(now),
        }),
        loadTriageDecisionCounts(userIds, now),
      ]);
      const perUser = buildTriageContextByUser(userIds, now, triageTimeline.pieces, decisionCounts);

      triageByRequest = new Map<string, TriageResult>();
      for (const r of pendingRows) {
        const reqStart = r.requestedStart.getTime();
        const reqEnd = r.requestedEnd.getTime();
        const day = dayOf(r.requestedStart);
        const dayStart = day?.start.getTime() ?? reqStart;
        const dayEnd = day?.end.getTime() ?? reqEnd;
        const adj = adjacencyFor(triageTimeline.pieces, r.userId, reqStart, reqEnd, dayStart, dayEnd);
        const ctx = perUser.get(r.userId) ?? { avgDailyTotalMs: 0, approved: 0, rejected: 0 };
        const triage = triageRequest({
          requestedStartMs: reqStart,
          requestedEndMs: reqEnd,
          reason: r.reason,
          context: {
            autoTrackedSameDayMs: adj.autoTrackedSameDayMs,
            closestAutoEdgeMs: adj.closestAutoEdgeMs,
            avgDailyTotalMs: ctx.avgDailyTotalMs,
            rejectedLast30Days: ctx.rejected,
            approvedLast30Days: ctx.approved,
            requestAgeMs: Math.max(0, now - r.createdAt.getTime()),
          },
        });
        triageByRequest.set(r.id, triage);
      }
    }

    function deliveryFor(r: (typeof rows)[number]): Pick<MtrListEntry, 'larkDeliveryStatus' | 'latestLarkMessageStatus'> {
      const latest = r.larkMessages
        .slice()
        .sort((a, b) => b.version - a.version || b.createdAt.getTime() - a.createdAt.getTime())[0];
      if (!latest) return { larkDeliveryStatus: 'none', latestLarkMessageStatus: null };
      if (['SENT', 'DECIDED', 'CANCELLED', 'SUPERSEDED'].includes(latest.status)) {
        return { larkDeliveryStatus: 'sent', latestLarkMessageStatus: latest.status };
      }
      if (['SEND_FAILED', 'UPDATE_FAILED'].includes(latest.status)) {
        return { larkDeliveryStatus: latest.attempts >= 25 ? 'failed' : 'retrying', latestLarkMessageStatus: latest.status };
      }
      return { larkDeliveryStatus: 'queued', latestLarkMessageStatus: latest.status };
    }

    const out: MtrListEntry[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      version: r.version,
      ...deliveryFor(r),
      requestedStart: r.requestedStart.toISOString(),
      requestedEnd: r.requestedEnd.toISOString(),
      reason: r.reason,
      larkTaskGuid: r.larkTaskGuid,
      taskSummary: r.taskSummary,
      decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
      decidedReason: r.decidedReason,
      createdAt: r.createdAt.toISOString(),
      user: { id: r.user.id, name: r.user.name, email: r.user.email, ...personFacets(r.user) },
      approver: r.approver ? { id: r.approver.id, name: r.approver.name, email: r.approver.email } : null,
      triage: triageByRequest?.get(r.id) ?? null,
    }));
    res.json({
      requests: out,
      scope: req.scope.scope,
      // True when decided history was cut short. Pending is never truncated.
      truncated,
      ...(range && !('error' in range) ? { from: range.from, to: range.to, tz: range.tz } : {}),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/manual-time-requests/:id/decide
 * Body: { action: 'approve' | 'reject', reason?: string }
 *
 * Dashboard mirror of the Lark IM card flow. Same DB effects (status,
 * decidedAt, decidedReason, TimeEntry on approve). Best-effort refresh of
 * the Lark card so the approver chat matches DB truth.
 *
 * Authorization is enforced inside `decideByUser` by checking the requester's
 * userId is in `req.scope.userIds`. We block MEMBERs at the router level so
 * a MEMBER hitting this endpoint never even hits the service.
 */
adminRouter.post('/manual-time-requests/:id/decide', requireAnyCapability(APPROVAL_DECIDERS), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const action = typeof req.body?.action === 'string' ? req.body.action : '';
    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({ error: 'invalid_action' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) || undefined : undefined;
    const out = await decideByUser({
      requestId: id,
      action,
      deciderUserId: req.user.sub,
      deciderRole: req.user.role,
      // Who may decide, not who may read: HR decides only for her own team.
      scopeUserIds: req.scope.editUserIds,
      reason,
    });
    if (!out) return res.status(404).json({ error: 'not_found' });
    if (out.noop === 'forbidden') return res.status(403).json({ error: 'forbidden' });
    if (out.noop === 'self_approval_forbidden') return res.status(403).json({ error: 'self_approval_forbidden' });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Timesheets matrix (MANAGER and above)
// ============================================================================

const TIMESHEETS_MAX_DAYS = 60;
const TIMESHEETS_DEFAULT_DAYS = 14;

interface ResolvedTimesheetRange {
  from: string;
  to: string;
  tz: string;
}

interface TimesheetRangeError {
  status: number;
  error: string;
  extras?: Record<string, unknown>;
}

/** Pull tz / from / to from the query and validate. Returns either a
 *  resolved range or the error shape the route should respond with. */
function resolveTimesheetRange(req: { query: Record<string, unknown> }, workspaceTz: string): ResolvedTimesheetRange | TimesheetRangeError {
  if (req.query.tz !== undefined) {
    if (typeof req.query.tz !== 'string') return { status: 400, error: 'invalid_tz' };
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: req.query.tz });
    } catch {
      return { status: 400, error: 'invalid_tz' };
    }
  }
  const tz = workspaceTz;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return { status: 400, error: 'invalid_tz' };
  }
  const todayKey = dateKeyInTimeZone(new Date(), tz);

  const to = isYmd(req.query.to) ? (req.query.to as string) : todayKey;
  const from = isYmd(req.query.from) ? (req.query.from as string) : addDays(to, -(TIMESHEETS_DEFAULT_DAYS - 1));

  if (from > to) return { status: 400, error: 'invalid_range' };
  const len = dateRange(from, to).length;
  if (len > TIMESHEETS_MAX_DAYS) {
    return { status: 400, error: 'range_too_long', extras: { maxDays: TIMESHEETS_MAX_DAYS } };
  }
  return { from, to, tz };
}

/** Build the matrix + the user list, used by both the JSON and CSV endpoints. */
async function loadTimesheetData(
  scope: { userIds: string[]; workspaceId: string },
  range: ResolvedTimesheetRange,
) {
  if (!localDayWindow(range.from, range.tz) || !localDayWindow(range.to, range.tz)) {
    throw new Error('timesheet_range_unresolvable');
  }

  // Four independent reads, one round trip deep. The sample column is counted
  // in Postgres (see countActivitySamplesByDay) rather than by shipping every
  // sample of the range here to add them up.
  const [timeline, calendarInputs, sampleCounts, users] = await Promise.all([
    loadTimeline({ userIds: scope.userIds, from: range.from, to: range.to, tz: range.tz }),
    timesheetCalendarInputs({
      workspaceId: scope.workspaceId,
      tz: range.tz,
      userIds: scope.userIds,
      from: range.from,
      to: range.to,
    }),
    countActivitySamplesByDay({ userIds: scope.userIds, days: dateKeysBetween(range.from, range.to), tz: range.tz }),
    prisma.user.findMany({
      where: { id: { in: scope.userIds } },
      select: { id: true, name: true, email: true, avatarUrl: true, ...PERSON_FACETS_SELECT },
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
    }),
  ]);
  const matrix = timesheetMatrixFromBuckets({
    from: range.from,
    to: range.to,
    tz: range.tz,
    days: timeline.days,
    buckets: timeline.buckets,
    ...calendarInputs,
  });
  for (const [userId, perDay] of sampleCounts) {
    const userCells = matrix.cells[userId];
    if (!userCells) continue;
    for (const [day, n] of perDay) {
      const cell = userCells[day];
      if (cell) cell.activitySampleCount += n;
    }
  }
  return {
    matrix,
    users: users.map(({ team, unit, ...u }) => ({ ...u, ...personFacets({ role: u.role, team, unit }) })),
    calendar: calendarInputs,
  };
}

/**
 * GET /v1/admin/timesheets?from=YYYY-MM-DD&to=YYYY-MM-DD&tz=IANA
 *
 * Per-user × per-day matrix of total worked / meeting / manual time, scoped.
 * Powers the Team page — a Hubstaff-style at-a-glance view of "who tracked
 * what across the last week or two."
 *
 * Defaults: trailing 14 days ending today in the workspace timezone. Hard cap
 * at 60 days so a typo can't melt the DB.
 */
adminRouter.get('/timesheets', requireAnyCapability(['reports.team.read', 'reports.workspace.read']), readMemoScope, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const range = resolveTimesheetRange(req, req.scope.workspaceTimezone);
    if ('error' in range) return res.status(range.status).json({ error: range.error, ...(range.extras ?? {}) });
    const { matrix, users } = await loadTimesheetData(req.scope, range);
    if (!matrix) return res.status(400).json({ error: 'invalid_date_or_tz' });
    res.json({ ...matrix, scope: req.scope.scope, users });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/admin/timesheets.csv?from=&to=&tz=
 *
 * Same scope + range + validation as the JSON endpoint, but emits a row-per-
 * (user, day) CSV that opens cleanly in Excel/Sheets. A day with no time and
 * nothing to say is dropped — managers exporting a 30-day audit don't want to
 * scroll through "Sat: 0" — but a day the rules charged (leave nobody
 * applied for) stays, with no hours: that is the row the export is for.
 */
adminRouter.get('/timesheets.csv', requireAnyCapability(['reports.team.read', 'reports.workspace.read']), readMemoScope, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const range = resolveTimesheetRange(req, req.scope.workspaceTimezone);
    if ('error' in range) return res.status(range.status).json({ error: range.error, ...(range.extras ?? {}) });
    const { matrix, users, calendar } = await loadTimesheetData(req.scope, range);
    if (!matrix) return res.status(400).json({ error: 'invalid_date_or_tz' });

    // The attendance rules' reading of each day, so the sheet says which days
    // fell short without the reader redoing the arithmetic. Empty when the
    // rules are off, the day was fine, or a manager corrected it — a
    // corrected day is the corrector's call, as on the reports.
    const userIds = users.map((u) => u.id);
    const [rules, overrideFor] = await Promise.all([
      loadAttendanceRuleContext({
        workspaceId: req.scope.workspaceId,
        tz: matrix.tz,
        userIds,
        from: range.from,
        to: range.to,
      }),
      loadOverrideLookup({ userIds, from: range.from, to: range.to }),
    ]);
    const lines: string[] = [];
    lines.push(
      'name,email,role,day,worked_h,meeting_h,manual_h,total_h,invalidated_h,first_activity,last_activity,activity_samples,remark,rule_leave_days',
    );
    // Stable ordering: user (role-then-name like the JSON), then day asc.
    for (const u of users) {
      for (const day of matrix.days) {
        const cell = matrix.cells[u.id]?.[day] ?? emptyTimesheetCell();
        const verdict = overrideFor(u.id, day)
          ? null
          : rules.judge(
            u.id,
            day,
            calendar.dayStatusFor(u.id, day),
            Math.round(cell.totalMs / 60_000),
            (other) => Math.round((matrix.cells[u.id]?.[other]?.totalMs ?? 0) / 60_000),
          );
        if (cell.totalMs === 0 && !verdict) continue;
        const first = cell.firstActivityMs ? fmtTimeForTz(cell.firstActivityMs, matrix.tz) : '';
        const last = cell.lastActivityMs ? fmtTimeForTz(cell.lastActivityMs, matrix.tz) : '';
        lines.push(
          [
            csv(u.name),
            csv(u.email),
            u.role,
            day,
            msToHours(cell.workedMs),
            msToHours(cell.meetingMs),
            msToHours(cell.manualMs),
            msToHours(cell.totalMs),
            msToHours(cell.invalidatedMs),
            first,
            last,
            String(cell.activitySampleCount),
            ...remarkCells(verdict),
          ].join(','),
        );
      }
    }

    const filename = `timesheets-${range.from}-to-${range.to}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(lines.join('\n') + '\n');
  } catch (err) {
    next(err);
  }
});

/** The remark and the leave a rule charged, or two empty cells. */
function remarkCells(verdict: AttendanceRuleVerdict | null): [string, string] {
  if (!verdict) return ['', ''];
  return [csv(ATTENDANCE_RULE_LABEL[verdict.tag]), String(verdict.penaltyDays)];
}

/** Quote a CSV cell if it contains a comma, quote, or newline. */
function csv(s: string): string {
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** 2-decimal hours, eg 90 min → "1.50". */
function msToHours(ms: number): string {
  return (ms / 3_600_000).toFixed(2);
}

/** Format an epoch in a tz as HH:MM (24h) for CSV. */
function fmtTimeForTz(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

// ============================================================================
// Teams CRUD (read = MANAGER+, write = ADMIN)
// ============================================================================

interface TeamDto {
  id: string;
  name: string;
  managers: Array<{
    id: string;
    name: string;
    email: string;
    avatarUrl: string | null;
    role: 'ADMIN' | 'MANAGER' | 'MEMBER' | 'HR';
    teamId: string | null;
  }>;
  managerIds: string[];
  managerCount: number;
  /** Compatibility alias for old clients; first manager by assignment time. */
  managerId: string | null;
  memberCount: number;
  createdAt: string;
}

function serializeTeam(t: {
  id: string;
  name: string;
  managers: Array<{
    user: {
      id: string;
      name: string;
      email: string;
      avatarUrl: string | null;
      role: 'ADMIN' | 'MANAGER' | 'MEMBER' | 'HR';
      teamId: string | null;
    };
  }>;
  members: Array<{ id: string }>;
  createdAt: Date;
}): TeamDto {
  const managers = t.managers.map((row) => row.user);
  return {
    id: t.id,
    name: t.name,
    managers,
    managerIds: managers.map((m) => m.id),
    managerCount: managers.length,
    managerId: managers[0]?.id ?? null,
    memberCount: t.members.length,
    createdAt: t.createdAt.toISOString(),
  };
}

function includeTeamForDto() {
  return {
    members: { select: { id: true } },
    managers: {
      orderBy: { createdAt: 'asc' as const },
      select: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
            role: true,
            teamId: true,
          },
        },
      },
    },
  };
}

async function loadTeamDto(teamId: string, workspaceId: string): Promise<TeamDto | null> {
  const team = await prisma.team.findFirst({
    where: { id: teamId, workspaceId },
    include: includeTeamForDto(),
  });
  return team ? serializeTeam(team) : null;
}

class TeamManagerRouteError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: {
      error: string;
      teamId?: string;
      teamName?: string;
      managedTeamId?: string;
      managedTeamName?: string;
    },
  ) {
    super(body.error);
  }
}

function throwTeamManagerError(result: Exclude<OrgMutationResult, { ok: true }>): never {
  const { ok: _ok, ...body } = result;
  if (result.error === 'manager_already_assigned') {
    throw new TeamManagerRouteError(409, body);
  }
  if (result.error === 'managed_user_team_locked') {
    throw new TeamManagerRouteError(409, body);
  }
  if (result.error === 'team_not_found') {
    throw new TeamManagerRouteError(404, { error: 'not_found' });
  }
  if (result.error === 'user_not_found') {
    throw new TeamManagerRouteError(404, { error: 'not_found' });
  }
  throw new TeamManagerRouteError(400, { error: result.error });
}

function isTeamManagerUniqueError(err: unknown) {
  const maybe = err as { code?: string; meta?: { target?: string[] } };
  return maybe?.code === 'P2002' && Array.isArray(maybe.meta?.target) && maybe.meta.target.includes('userId');
}

function hasCompletedMemberSetup(input: { teamId: string | null; shiftId: string | null }): boolean {
  return Boolean(input.teamId && input.shiftId);
}

/**
 * GET /v1/admin/teams — workspace teams visible to the caller.
 *
 * ADMIN         → every team in the workspace.
 * MANAGER       → their managed team.
 * MEMBER        → 403 (members don't need a team list; their teamId is on /me).
 */
/**
 * GET /v1/admin/units — the employers in this workspace (EMIAC, MACOBS), for
 * the People unit picker and the report downloads' unit choice. Names only,
 * nothing personal, so anyone signed in may read them.
 */
adminRouter.get('/units', async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const units = await prisma.unit.findMany({
      where: { workspaceId: req.scope.workspaceId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    res.json({ units });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/teams', requireCapability('teams.read'), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const where: Prisma.TeamWhereInput = { workspaceId: req.scope.workspaceId };
    // Whoever runs People (admin, HR — who assigns people to teams) sees every
    // team; a manager the one they manage.
    if (!hasPermission(req.scope.capabilities, 'people.manage')) where.managers = { some: { userId: req.user.sub } };
    const teams = await prisma.team.findMany({
      where,
      include: includeTeamForDto(),
      orderBy: { name: 'asc' },
    });
    res.json({ teams: teams.map(serializeTeam) });
  } catch (err) {
    next(err);
  }
});

/** Body shape: { name: string, managerIds?: string[] } (managerId is accepted as a compatibility alias). */
adminRouter.post('/teams', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length === 0 || name.length > 80) return res.status(400).json({ error: 'invalid_name' });
    const managerIds = normalizeManagerIds(req.body?.managerIds ?? req.body?.managerId);
    const teamId = await prisma.$transaction(async (tx) => {
      const team = await tx.team.create({
        data: { workspaceId: req.scope!.workspaceId, name },
        select: { id: true },
      });
      for (const managerId of managerIds) {
        const added = await addTeamManager(tx, { workspaceId: req.scope!.workspaceId, teamId: team.id, userId: managerId });
        if (!added.ok) throwTeamManagerError(added);
      }
      return team.id;
    });
    const team = await loadTeamDto(teamId, req.scope.workspaceId);
    res.status(201).json(team);
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    if (isTeamManagerUniqueError(err)) return res.status(409).json({ error: 'manager_already_assigned' });
    next(err);
  }
});

/** PATCH body: { name?: string, managerIds?: string[] } (managerId replaces with one manager for old clients). */
adminRouter.patch('/teams/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.team.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }

    const data: { name?: string } = {};
    if (typeof req.body?.name === 'string') {
      const name = req.body.name.trim();
      if (name.length === 0 || name.length > 80) return res.status(400).json({ error: 'invalid_name' });
      data.name = name;
    }
    const replacesManagers = 'managerIds' in (req.body ?? {}) || 'managerId' in (req.body ?? {});
    const managerIds = replacesManagers
      ? normalizeManagerIds(req.body?.managerIds ?? req.body?.managerId)
      : null;
    if (Object.keys(data).length === 0 && !replacesManagers) return res.status(400).json({ error: 'nothing_to_update' });

    await prisma.$transaction(async (tx) => {
      if (Object.keys(data).length > 0) {
        await tx.team.update({ where: { id }, data });
      }
      if (managerIds) {
        const replaced = await replaceTeamManagers(tx, { workspaceId: req.scope!.workspaceId, teamId: id, managerIds });
        if (!replaced.ok) throwTeamManagerError(replaced);
      }
    });
    const team = await loadTeamDto(id, req.scope.workspaceId);
    res.json(team);
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    if (isTeamManagerUniqueError(err)) return res.status(409).json({ error: 'manager_already_assigned' });
    next(err);
  }
});

adminRouter.post('/teams/:id/managers', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const teamId = req.params.id;
    if (!teamId) return res.status(400).json({ error: 'missing_id' });
    const userId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : typeof req.body?.managerId === 'string' ? req.body.managerId.trim() : '';
    if (!userId) return res.status(400).json({ error: 'manager_required' });
    await prisma.$transaction(async (tx) => {
      const added = await addTeamManager(tx, { workspaceId: req.scope!.workspaceId, teamId, userId });
      if (!added.ok) throwTeamManagerError(added);
    });
    const team = await loadTeamDto(teamId, req.scope.workspaceId);
    if (!team) return res.status(404).json({ error: 'not_found' });
    res.status(201).json(team);
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    if (isTeamManagerUniqueError(err)) return res.status(409).json({ error: 'manager_already_assigned' });
    next(err);
  }
});

adminRouter.delete('/teams/:id/managers/:userId', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const teamId = req.params.id;
    const userId = req.params.userId;
    if (!teamId || !userId) return res.status(400).json({ error: 'missing_id' });
    await prisma.$transaction(async (tx) => {
      const removed = await removeTeamManager(tx, { workspaceId: req.scope!.workspaceId, teamId, userId });
      if (!removed.ok) throwTeamManagerError(removed);
    });
    const team = await loadTeamDto(teamId, req.scope.workspaceId);
    if (!team) return res.status(404).json({ error: 'not_found' });
    res.json(team);
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    next(err);
  }
});

/**
 * DELETE /v1/admin/teams/:id — drops the team. Members keep their User row;
 * their teamId silently goes null (Prisma onDelete: SetNull from the schema).
 * Lark identities and time history are untouched — managers may want to
 * re-team people on the dashboard's /users page after a reorg.
 */
adminRouter.delete('/teams/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.team.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    await prisma.$transaction(async (tx) => {
      const deleted = await deleteTeam(tx, { workspaceId: req.scope!.workspaceId, teamId: id });
      if (!deleted.ok) throwTeamManagerError(deleted);
    });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    next(err);
  }
});

// ============================================================================
// PATCH a user (ADMIN-only). role / name / teamId / shiftId.
// ============================================================================

const VALID_ROLES = ['ADMIN', 'MANAGER', 'MEMBER', 'HR'] as const;
type ValidRole = (typeof VALID_ROLES)[number];
const VALID_ACTIVITY_ROLE_TITLES = ['DEVELOPER', 'DESIGNER', 'SALES', 'OTHER'] as const;
type ValidActivityRoleTitle = (typeof VALID_ACTIVITY_ROLE_TITLES)[number];

/**
 * HR manages people, but never an admin or another HR: those, and handing out
 * either role, stay with admins.
 */
function hrMayNotManage(req: Request, target: { role: string }): boolean {
  return !req.scope!.isAdmin && (target.role === 'ADMIN' || target.role === 'HR');
}

adminRouter.patch('/users/:id', requireCapability('people.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (hrMayNotManage(req, existing)) return res.status(403).json({ error: 'admin_only_target' });

    const data: {
      name?: string;
      role?: ValidRole;
      activityRoleTitle?: ValidActivityRoleTitle;
      managerId?: string | null;
      shiftId?: string | null;
      shiftAssignedAt?: Date | null;
      idleWarningSeconds?: number | null;
      provisioningStatus?: 'ACTIVE';
      birthDate?: Date | null;
      unitId?: string | null;
    } = {};
    let idleWarningAudit:
      | {
          previous: number | null;
          next: number | null;
          screenshotIntervalMin: number;
          idleThresholdMin: number;
        }
      | null = null;
    let requestedTeamId: string | null | undefined = undefined;
    let shiftAssignment:
      | {
          effectiveFrom: Date;
          shiftId: string | null;
          shiftNameSnapshot: string | null;
          scheduleSnapshot: Prisma.InputJsonValue | null;
          bufferMinSnapshot: number | null;
        }
      | null = null;

    if (typeof req.body?.name === 'string') {
      const name = req.body.name.trim();
      if (name.length === 0 || name.length > 80) return res.status(400).json({ error: 'invalid_name' });
      data.name = name;
    }

    // birthDate: 'YYYY-MM-DD' to set, null to clear. Parsed at UTC midnight so
    // the DATE column stores the day that was typed, whatever the server's zone.
    if (req.body?.birthDate !== undefined) {
      const raw: unknown = req.body.birthDate;
      if (raw === null) {
        data.birthDate = null;
      } else if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
        const parsed = new Date(`${raw}T00:00:00.000Z`);
        // Date rolls an impossible day over ("2026-02-31" became 3 March), so
        // the round trip must give back exactly what was typed.
        if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
          return res.status(400).json({ error: 'invalid_birth_date' });
        }
        data.birthDate = parsed;
      } else {
        return res.status(400).json({ error: 'invalid_birth_date' });
      }
    }

    if (typeof req.body?.role === 'string') {
      if (!(VALID_ROLES as readonly string[]).includes(req.body.role)) {
        return res.status(400).json({ error: 'invalid_role' });
      }
      if (req.body.role === 'MANAGER') {
        return res.status(400).json({ error: 'manager_role_is_derived' });
      }
      // HR can make someone a member; admin and HR are an admin's to give.
      if (!req.scope.isAdmin && req.body.role !== 'MEMBER') {
        return res.status(403).json({ error: 'role_not_allowed' });
      }
      data.role = req.body.role as ValidRole;
    }

    if (typeof req.body?.activityRoleTitle === 'string') {
      if (!(VALID_ACTIVITY_ROLE_TITLES as readonly string[]).includes(req.body.activityRoleTitle)) {
        return res.status(400).json({ error: 'invalid_activity_role_title' });
      }
      data.activityRoleTitle = req.body.activityRoleTitle as ValidActivityRoleTitle;
    }

    if ('teamId' in (req.body ?? {})) {
      const raw = req.body.teamId;
      if (raw === null || raw === '') {
        requestedTeamId = null;
      } else if (typeof raw === 'string') {
        requestedTeamId = raw;
      } else {
        return res.status(400).json({ error: 'invalid_teamId' });
      }
    }

    // unitId: a Unit of this workspace, or null to clear. Says which employer
    // the person works for; reports filter and download by it.
    if ('unitId' in (req.body ?? {})) {
      const raw = req.body.unitId;
      if (raw === null || raw === '') {
        data.unitId = null;
      } else if (typeof raw === 'string') {
        const unit = await prisma.unit.findUnique({ where: { id: raw }, select: { workspaceId: true } });
        if (!unit || unit.workspaceId !== req.scope.workspaceId) {
          return res.status(400).json({ error: 'unit_out_of_workspace' });
        }
        data.unitId = raw;
      } else {
        return res.status(400).json({ error: 'invalid_unitId' });
      }
    }

    if ('managerId' in (req.body ?? {})) {
      const raw = req.body.managerId;
      if (raw === null || raw === '') {
        data.managerId = null;
      } else {
        return res.status(400).json({ error: 'manager_id_deprecated' });
      }
    }

    if ('idleWarningSeconds' in (req.body ?? {})) {
      // A monitoring setting, like the countdown on Team settings: an admin's.
      if (!req.scope.isAdmin) return res.status(403).json({ error: 'admin_required_for_idle_warning' });
      const raw = req.body.idleWarningSeconds;
      const parsedWarning = raw === null ? { success: true as const, data: null } : IdleWarningSecondsSchema.safeParse(raw);
      if (!parsedWarning.success) {
        return res.status(400).json({ error: 'invalid_idle_warning_seconds' });
      }
      const warningSeconds = parsedWarning.data;
      const defaults = await loadPolicyDefaults(req.scope.workspaceId);
      const idleThresholdMin = existing.idleThresholdMin ?? defaults.idleThresholdMin;
      if (warningSeconds != null && warningSeconds >= idleThresholdMin * 60) {
        return res.status(400).json({ error: 'idle_warning_requires_higher_threshold' });
      }
      data.idleWarningSeconds = warningSeconds;
      if (warningSeconds !== existing.idleWarningSeconds) {
        idleWarningAudit = {
          previous: existing.idleWarningSeconds,
          next: warningSeconds,
          screenshotIntervalMin: existing.screenshotIntervalMin ?? defaults.screenshotIntervalMin,
          idleThresholdMin,
        };
      }
    }

    // Forward-only shift assignment. New TimeEntries snapshot `shiftIdAtStart`;
    // history is preserved even when the user's shift later changes.
    if ('shiftId' in (req.body ?? {})) {
      const raw = req.body.shiftId;
      const effectiveFrom = new Date();
      if (raw === null || raw === '') {
        data.shiftId = null;
        data.shiftAssignedAt = null;
        shiftAssignment = {
          effectiveFrom,
          shiftId: null,
          shiftNameSnapshot: null,
          scheduleSnapshot: null,
          bufferMinSnapshot: null,
        };
      } else if (typeof raw === 'string') {
        const s = await prisma.shift.findUnique({
          where: { id: raw },
          select: { workspaceId: true, name: true, schedule: true, bufferMin: true },
        });
        if (!s || s.workspaceId !== req.scope.workspaceId) {
          return res.status(400).json({ error: 'shift_out_of_workspace' });
        }
        data.shiftId = raw;
        data.shiftAssignedAt = effectiveFrom;
        shiftAssignment = {
          effectiveFrom,
          shiftId: raw,
          shiftNameSnapshot: s.name,
          scheduleSnapshot: s.schedule,
          bufferMinSnapshot: s.bufferMin,
        };
      } else {
        return res.status(400).json({ error: 'invalid_shiftId' });
      }
    }

    if (
      existing.provisioningStatus === 'PENDING' &&
      !existing.deactivatedAt &&
      hasCompletedMemberSetup({
        teamId: requestedTeamId !== undefined ? requestedTeamId : existing.teamId,
        shiftId: data.shiftId !== undefined ? data.shiftId : existing.shiftId,
      })
    ) {
      data.provisioningStatus = 'ACTIVE';
    }

    if (Object.keys(data).length === 0 && requestedTeamId === undefined) return res.status(400).json({ error: 'nothing_to_update' });

    // Safety: never demote the workspace's last active ADMIN. Without this,
    // a careless admin could lock everyone out of full-workspace privileges.
    if (data.role && data.role !== 'ADMIN' && existing.role === 'ADMIN') {
      const admins = await prisma.user.count({
        where: { workspaceId: req.scope.workspaceId, role: 'ADMIN', deactivatedAt: null },
      });
      if (admins <= 1) return res.status(400).json({ error: 'last_admin_protected' });
    }
    if (data.role === 'MEMBER') {
      const managed = await prisma.teamManager.findUnique({
        where: { userId: id },
        select: { team: { select: { id: true, name: true } } },
      });
      if (managed) {
        return res.status(400).json({
          error: 'remove_team_manager_first',
          teamId: managed.team.id,
          teamName: managed.team.name,
        });
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (shiftAssignment) {
        await tx.shiftAssignment.updateMany({
          where: { userId: id, effectiveTo: null },
          data: { effectiveTo: shiftAssignment.effectiveFrom },
        });
        await tx.shiftAssignment.create({
          data: {
            userId: id,
            shiftId: shiftAssignment.shiftId,
            effectiveFrom: shiftAssignment.effectiveFrom,
            shiftNameSnapshot: shiftAssignment.shiftNameSnapshot,
            bufferMinSnapshot: shiftAssignment.bufferMinSnapshot,
            ...(shiftAssignment.scheduleSnapshot === null ? {} : { scheduleSnapshot: shiftAssignment.scheduleSnapshot }),
          },
        });
      }
      if (Object.keys(data).length > 0) {
        await tx.user.update({
          where: { id },
          data,
        });
      }
      if (data.provisioningStatus === 'ACTIVE') {
        await settleAccessRequestFromDashboard(tx, { userId: id, decision: 'APPROVED', decidedById: req.user!.sub });
      }
      if (idleWarningAudit) {
        await tx.monitoringSettingsAudit.create({
          data: {
            workspaceId: req.scope!.workspaceId,
            actorId: req.user!.sub,
            targetUserId: id,
            scope: 'MEMBER_OVERRIDE',
            previousScreenshotIntervalMin: idleWarningAudit.screenshotIntervalMin,
            previousIdleThresholdMin: idleWarningAudit.idleThresholdMin,
            previousIdleWarningSeconds: idleWarningAudit.previous,
            nextScreenshotIntervalMin: idleWarningAudit.screenshotIntervalMin,
            nextIdleThresholdMin: idleWarningAudit.idleThresholdMin,
            nextIdleWarningSeconds: idleWarningAudit.next,
            riskLevel: monitoringRiskLevel({
              screenshotIntervalMin: idleWarningAudit.screenshotIntervalMin,
              idleThresholdMin: idleWarningAudit.idleThresholdMin,
            }),
          },
        });
      }
      if (requestedTeamId !== undefined) {
        const assigned = await assignUserToTeam(tx, {
          workspaceId: req.scope!.workspaceId,
          userId: id,
          teamId: requestedTeamId,
          roleOverride: data.role,
        });
        if (!assigned.ok) throwTeamManagerError(assigned);
      }
      return tx.user.findUniqueOrThrow({
        where: { id },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          activityRoleTitle: true,
          teamId: true,
          unitId: true,
          managerId: true,
          shiftId: true,
          idleWarningSeconds: true,
          provisioningStatus: true,
          deactivatedAt: true,
          createdAt: true,
        },
      });
    });
    // A corrected birthday moves (or removes) this year's grant if it is in
    // the month still running; write that now rather than at the next sweep.
    if (data.birthDate !== undefined) {
      await ensureAccruals({
        workspaceId: req.scope.workspaceId,
        userId: id,
        asOf: dateKeyInTimeZone(Date.now(), req.scope.workspaceTimezone),
      });
    }
    res.json({
      ...updated,
      deactivatedAt: updated.deactivatedAt ? updated.deactivatedAt.toISOString() : null,
      createdAt: updated.createdAt.toISOString(),
    });
  } catch (err) {
    if (err instanceof TeamManagerRouteError) return res.status(err.status).json(err.body);
    next(err);
  }
});

/**
 * POST /v1/admin/users
 *
 * Invite a new teammate. ADMIN-only. The new user is created in the
 * caller's workspace with a one-time random password — the user
 * resets it on first login via the existing /v1/auth flow (out of
 * scope here: emailing the credentials is the admin's responsibility
 * for v1; an email-based magic-link flow is a candidate for M19+).
 *
 * Returns 409 on a duplicate email (the email is workspace-global per
 * the schema's @unique constraint on User.email).
 */
adminRouter.post('/users', requireCapability('people.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });

    const emailRaw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const nameRaw = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const roleRaw = typeof req.body?.role === 'string' ? req.body.role : 'MEMBER';
    const activityRoleRaw = typeof req.body?.activityRoleTitle === 'string' ? req.body.activityRoleTitle : 'OTHER';

    if (!emailRaw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    if (nameRaw.length === 0 || nameRaw.length > 80) {
      return res.status(400).json({ error: 'invalid_name' });
    }
    if (!(VALID_ROLES as readonly string[]).includes(roleRaw)) {
      return res.status(400).json({ error: 'invalid_role' });
    }
    if (roleRaw === 'MANAGER') {
      return res.status(400).json({ error: 'manager_role_is_derived' });
    }
    if (!req.scope.isAdmin && roleRaw !== 'MEMBER') {
      return res.status(403).json({ error: 'role_not_allowed' });
    }
    if (!(VALID_ACTIVITY_ROLE_TITLES as readonly string[]).includes(activityRoleRaw)) {
      return res.status(400).json({ error: 'invalid_activity_role_title' });
    }
    const dupe = await prisma.user.findUnique({ where: { email: emailRaw }, select: { id: true } });
    if (dupe) return res.status(409).json({ error: 'email_taken' });

    // Pre-create an ACTIVE shell with NO password — identity comes from Lark.
    // When this person first signs in with Lark, they're matched by email and
    // pick up this pre-assigned role (no PENDING review needed for invitees).
    // Capture settings are left NULL → inherit the workspace policy default.
    const created = await prisma.user.create({
      data: {
        workspaceId: req.scope.workspaceId,
        email: emailRaw,
        name: nameRaw,
        role: roleRaw as ValidRole,
        activityRoleTitle: activityRoleRaw as ValidActivityRoleTitle,
        passwordHash: null,
        provisioningStatus: 'ACTIVE',
      },
      select: { id: true, email: true, name: true, role: true, activityRoleTitle: true, provisioningStatus: true, createdAt: true },
    });
    res.status(201).json({ ...created, createdAt: created.createdAt.toISOString() });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/users/:id/deactivate
 *
 * Soft-deactivate. The user stays in the database (history + reports
 * preserved) but can't log in and won't appear in admin/scope queries.
 * Last-ADMIN safety mirrors the PATCH path — you can't lock the
 * workspace out of full privileges via deactivation either.
 *
 * Their refresh tokens are revoked in the same transaction, so the session
 * they are holding right now dies with the flag. Setting the flag alone left
 * a live agent rotating its token indefinitely; what stopped it was the agent
 * noticing its own heartbeat had gone unauthorized, which is the client's good
 * manners rather than the server's decision. Any access token already issued
 * still works until it expires (JWT_ACCESS_TTL_SECONDS, 15 minutes by
 * default) — that is the window, and it cannot be closed without a database
 * read on every authenticated request.
 */
adminRouter.post('/users/:id/deactivate', requireCapability('people.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (hrMayNotManage(req, existing)) return res.status(403).json({ error: 'admin_only_target' });
    if (existing.deactivatedAt) {
      return res.status(409).json({ error: 'already_deactivated' });
    }
    const managed = await prisma.teamManager.findUnique({
      where: { userId: id },
      select: { team: { select: { id: true, name: true } } },
    });
    if (managed) {
      return res.status(400).json({
        error: 'remove_team_manager_first',
        teamId: managed.team.id,
        teamName: managed.team.name,
      });
    }
    if (existing.role === 'ADMIN') {
      const admins = await prisma.user.count({
        where: { workspaceId: req.scope.workspaceId, role: 'ADMIN', deactivatedAt: null },
      });
      if (admins <= 1) return res.status(400).json({ error: 'last_admin_protected' });
    }
    const [updated, revoked] = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id },
        data: { deactivatedAt: new Date() },
        select: { id: true, deactivatedAt: true },
      });
      const tokens = await tx.refreshToken.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // Turning away someone who was still waiting closes their Lark cards.
      await settleAccessRequestFromDashboard(tx, { userId: id, decision: 'REJECTED', decidedById: req.user!.sub });
      return [user, tokens] as const;
    });
    res.json({
      id: updated.id,
      deactivatedAt: updated.deactivatedAt!.toISOString(),
      sessionsRevoked: revoked.count,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/admin/users/:id/deletion-plan
 *
 * What deleting this person would destroy, computed and returned without
 * writing anything. The delete itself is irreversible and production keeps no
 * backups, so the number of rows about to go is something a human should read
 * before they confirm — not something they discover afterwards.
 */
adminRouter.get('/users/:id/deletion-plan', requireAdmin, async (req, res, next) => {
  try {
    if (!req.user || !req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const result = await planMemberDeletion({
      workspaceId: req.scope.workspaceId,
      userId: id,
      actorId: req.user.sub,
    });
    if (!result.ok) {
      const status = result.error === 'not_found' ? 404 : 400;
      return res.status(status).json({ error: result.error, teamName: result.teamName });
    }
    res.json(result.plan);
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /v1/admin/users/:id
 *
 * Permanent. Deactivation is the reversible option and stays the default in the
 * UI; this is for a record that must not exist any more.
 *
 * The caller must echo the person's email in `confirmEmail`. A member id in a
 * URL is not something anybody reads, and this endpoint destroys months of a
 * real person's work — the confirmation is the only thing standing between a
 * misplaced click and that.
 */
adminRouter.delete('/users/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!req.user || !req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });

    const confirmEmail = (req.body as { confirmEmail?: unknown } | undefined)?.confirmEmail;
    if (typeof confirmEmail !== 'string' || confirmEmail.trim().length === 0) {
      return res.status(400).json({ error: 'confirmation_required' });
    }

    const planned = await planMemberDeletion({
      workspaceId: req.scope.workspaceId,
      userId: id,
      actorId: req.user.sub,
    });
    if (!planned.ok) {
      const status = planned.error === 'not_found' ? 404 : 400;
      return res.status(status).json({ error: planned.error, teamName: planned.teamName });
    }
    if (confirmEmail.trim().toLowerCase() !== planned.plan.email.toLowerCase()) {
      return res.status(400).json({ error: 'confirmation_mismatch' });
    }

    const result = await deleteMember({
      workspaceId: req.scope.workspaceId,
      userId: id,
      actorId: req.user.sub,
    });
    if (!result.ok) {
      const status = result.error === 'not_found' ? 404 : 400;
      return res.status(status).json({ error: result.error, teamName: result.teamName });
    }

    // The one durable trace of a deletion, since the row it describes is gone.
    // pino takes the fields first; given second they were silently dropped.
    logger.warn({
      actorId: req.user.sub,
      workspaceId: req.scope.workspaceId,
      deleted: result.plan,
      storage: result.storage,
    }, 'member deleted');
    res.json({ ok: true, deleted: result.plan });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/users/:id/reactivate
 *
 * Reverse of deactivate. Idempotent: reactivating an already-active
 * user is a no-op + 200. Reactivation does NOT reset the password —
 * the user resumes with whatever creds they had before deactivation.
 */
adminRouter.post('/users/:id/reactivate', requireCapability('people.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.user.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (hrMayNotManage(req, existing)) return res.status(403).json({ error: 'admin_only_target' });
    if (!existing.deactivatedAt) {
      return res.json({ id: existing.id, deactivatedAt: null });
    }
    const updated = await prisma.user.update({
      where: { id },
      data: { deactivatedAt: null },
      select: { id: true, deactivatedAt: true },
    });
    res.json({ id: updated.id, deactivatedAt: updated.deactivatedAt });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/users/:id/activate
 *
 * Flip a PENDING (JIT-provisioned via Lark) user to ACTIVE so they can sign in.
 * The admin assigns team/manager/role via PATCH /users/:id first if desired;
 * this is the explicit "let them in" gate. Idempotent on an already-ACTIVE user.
 */
adminRouter.post('/users/:id/activate', requireCapability('people.manage'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, workspaceId: true, provisioningStatus: true, deactivatedAt: true, role: true },
    });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (hrMayNotManage(req, existing)) return res.status(403).json({ error: 'admin_only_target' });
    if (existing.deactivatedAt) return res.status(409).json({ error: 'deactivated' });
    if (existing.provisioningStatus === 'ACTIVE') {
      return res.json({ id: existing.id, provisioningStatus: 'ACTIVE' });
    }
    const updated = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id },
        data: { provisioningStatus: 'ACTIVE' },
        select: { id: true, provisioningStatus: true },
      });
      await settleAccessRequestFromDashboard(tx, { userId: id, decision: 'APPROVED', decidedById: req.user!.sub });
      return user;
    });
    res.json({ id: updated.id, provisioningStatus: updated.provisioningStatus });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// Anti-cheat flags review queue (MANAGER+ read, MANAGER+ resolve in scope)
// ============================================================================

interface FlagDto {
  id: string;
  userId: string;
  user: { id: string; name: string; email: string; avatarUrl: string | null };
  type: string;
  windowStart: string;
  windowEnd: string;
  riskScore: number;
  evidence: unknown;
  /** AI-assist plain-language explanation of this flag (M17). */
  explanation: { headline: string; detail: string };
  status: 'OPEN' | 'RESOLVED';
  resolution: 'DISMISSED' | 'CONFIRMED' | 'TIME_INVALIDATED' | null;
  resolvedById: string | null;
  resolvedBy: { id: string; name: string } | null;
  resolvedAt: string | null;
  resolvedNote: string | null;
  createdAt: string;
}

/**
 * GET /v1/admin/flags
 *
 * Lists anti-cheat flags raised for users in the caller's scope.
 *   ?status=OPEN (default) | RESOLVED | ALL
 *   ?type=IMPOSSIBLE_RATE|METRONOMIC|...
 *
 * Highest-risk OPEN flags first, then most recent. MEMBERs are 403'd here —
 * exposing your own flag list would let a cheater calibrate their pattern
 * against the detector. Managers see their team; admins see the workspace.
 */
adminRouter.get('/flags', requireAnyCapability(['flags.team.review', 'flags.workspace.review']), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const validStatuses = ['OPEN', 'RESOLVED'] as const;
    const validTypes = ['IMPOSSIBLE_RATE', 'METRONOMIC', 'LINEAR_MOUSE', 'SINGLE_CHANNEL', 'JIGGLER'] as const;
    const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'OPEN';
    const where: { userId: { in: string[] }; status?: (typeof validStatuses)[number]; type?: (typeof validTypes)[number] } = {
      // A review queue: what the caller may resolve (HR: only her own team).
      userId: { in: req.scope.editUserIds },
    };
    if (status !== 'ALL') {
      if (!(validStatuses as readonly string[]).includes(status)) return res.status(400).json({ error: 'invalid_status' });
      where.status = status as (typeof validStatuses)[number];
    }
    if (typeof req.query.type === 'string') {
      const t = req.query.type.toUpperCase();
      if (!(validTypes as readonly string[]).includes(t)) return res.status(400).json({ error: 'invalid_type' });
      where.type = t as (typeof validTypes)[number];
    }
    const rows = await prisma.activityFlag.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true, avatarUrl: true } },
        resolvedBy: { select: { id: true, name: true } },
      },
      orderBy: [
        // Most-risky open flags float to the top; resolved sorted by recency.
        { status: 'asc' },
        { riskScore: 'desc' },
        { createdAt: 'desc' },
      ],
      take: 200,
    });
    const flags: FlagDto[] = rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      user: { id: r.user.id, name: r.user.name, email: r.user.email, avatarUrl: r.user.avatarUrl },
      type: r.type,
      windowStart: r.windowStart.toISOString(),
      windowEnd: r.windowEnd.toISOString(),
      riskScore: r.riskScore,
      evidence: r.evidence,
      explanation: explainFlag({
        type: r.type,
        evidence: (r.evidence ?? {}) as Record<string, number>,
        riskScore: r.riskScore,
      }),
      status: r.status,
      resolution: r.resolution,
      resolvedById: r.resolvedById,
      resolvedBy: r.resolvedBy ? { id: r.resolvedBy.id, name: r.resolvedBy.name } : null,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      resolvedNote: r.resolvedNote,
      createdAt: r.createdAt.toISOString(),
    }));
    res.json({ flags, scope: req.scope.scope });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/admin/flags/groups?status=OPEN|RESOLVED
 *
 * The same flags, one row per person, day and kind of signal. The detector
 * raises a flag for every offending minute, so one stuck key on one afternoon
 * is forty cards; a reviewer decides about the afternoon, not each minute.
 * Each group carries its highest-risk flag's evidence and explanation, the
 * window it spans, and the ids a verdict will apply to.
 */
adminRouter.get('/flags/groups', requireAnyCapability(['flags.team.review', 'flags.workspace.review']), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const status = typeof req.query.status === 'string' ? req.query.status.toUpperCase() : 'OPEN';
    if (status !== 'OPEN' && status !== 'RESOLVED') return res.status(400).json({ error: 'invalid_status' });
    const tz = req.scope.workspaceTimezone;
    const rows = await prisma.activityFlag.findMany({
      where: { userId: { in: req.scope.editUserIds }, status },
      include: {
        user: { select: { id: true, name: true, email: true, avatarUrl: true, ...PERSON_FACETS_SELECT } },
        resolvedBy: { select: { id: true, name: true } },
      },
      orderBy: [{ windowStart: 'asc' }],
      // Resolved history is only ever skimmed; keep it bounded.
      ...(status === 'RESOLVED' ? { take: 2000 } : {}),
    });

    type Row = (typeof rows)[number];
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const key = `${r.userId}|${dateKeyInTimeZone(r.windowStart, tz)}|${r.type}`;
      const list = groups.get(key);
      if (list) list.push(r);
      else groups.set(key, [r]);
    }

    const out = [...groups.entries()].map(([key, list]) => {
      const peak = list.reduce((a, b) => (b.riskScore > a.riskScore ? b : a));
      const first = list[0]!;
      const last = list[list.length - 1]!;
      return {
        key,
        user: {
          id: first.user.id,
          name: first.user.name,
          email: first.user.email,
          avatarUrl: first.user.avatarUrl,
          ...personFacets(first.user),
        },
        date: dateKeyInTimeZone(first.windowStart, tz),
        type: first.type,
        count: list.length,
        windowStart: first.windowStart.toISOString(),
        windowEnd: last.windowEnd.toISOString(),
        riskScore: peak.riskScore,
        evidence: peak.evidence,
        explanation: explainFlag({
          type: peak.type,
          evidence: (peak.evidence ?? {}) as Record<string, number>,
          riskScore: peak.riskScore,
        }),
        flagIds: list.map((f) => f.id),
        resolution: status === 'RESOLVED' ? peak.resolution : null,
        resolvedBy: status === 'RESOLVED' && peak.resolvedBy ? { id: peak.resolvedBy.id, name: peak.resolvedBy.name } : null,
        resolvedAt: status === 'RESOLVED' && peak.resolvedAt ? peak.resolvedAt.toISOString() : null,
        resolvedNote: status === 'RESOLVED' ? peak.resolvedNote : null,
      };
    });
    // Riskiest and largest first for open; most recent first for resolved.
    out.sort((a, b) =>
      status === 'OPEN'
        ? b.riskScore - a.riskScore || b.count - a.count || (a.date < b.date ? 1 : -1)
        : (a.resolvedAt ?? '') < (b.resolvedAt ?? '') ? 1 : -1,
    );
    res.json({ groups: out, total: rows.length, scope: req.scope.scope });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/flags/resolve-many
 * Body: { flagIds: string[], resolution, note? }
 *
 * One verdict for a whole group. Each flag is resolved exactly as the single
 * endpoint would — scope-checked, OPEN only, and an invalidation per flag
 * window when time is invalidated. Flags already resolved are skipped, so a
 * retry is harmless.
 */
adminRouter.post('/flags/resolve-many', requireAnyCapability(['flags.team.review', 'flags.workspace.review']), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const ids = Array.isArray(req.body?.flagIds) ? (req.body.flagIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    if (ids.length === 0 || ids.length > 5000) return res.status(400).json({ error: 'invalid_flag_ids' });
    const resolution = typeof req.body?.resolution === 'string' ? req.body.resolution : '';
    if (!(VALID_RESOLUTIONS as readonly string[]).includes(resolution)) {
      return res.status(400).json({ error: 'invalid_resolution' });
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) || null : null;
    if (resolution === 'TIME_INVALIDATED' && !note) {
      return res.status(400).json({ error: 'missing_resolution_note' });
    }

    const flags = await prisma.activityFlag.findMany({
      where: { id: { in: ids }, status: 'OPEN' },
      include: { user: { select: { workspaceId: true } } },
    });
    if (flags.some((f) => !req.scope!.editUserIds.includes(f.userId))) {
      return res.status(403).json({ error: 'forbidden' });
    }
    // A manager is in their own scope; their own flags are an admin's call.
    if (!req.scope.isAdmin && flags.some((f) => f.userId === req.user!.sub)) {
      return res.status(403).json({ error: 'self_review_forbidden' });
    }

    const invalidatedMs = resolution === 'TIME_INVALIDATED' ? await calculateInvalidatedMs(flags) : 0;

    await prisma.$transaction(async (tx) => {
      await tx.activityFlag.updateMany({
        where: { id: { in: flags.map((f) => f.id) }, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolution: resolution as FlagResolution,
          resolvedById: req.user!.sub,
          resolvedAt: new Date(),
          resolvedNote: note,
        },
      });
      if (resolution === 'TIME_INVALIDATED') {
        await tx.timeInvalidation.createMany({
          data: flags.map((f) => ({
            workspaceId: f.user.workspaceId,
            flagId: f.id,
            userId: f.userId,
            windowStart: f.windowStart,
            windowEnd: f.windowEnd,
            invalidatedById: req.user!.sub,
            reason: note!,
          })),
        });
      }
    });

    res.json({ resolved: flags.length, resolution, timeInvalidated: resolution === 'TIME_INVALIDATED', invalidatedMs });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /v1/admin/flags/:id/resolve
 * Body: { resolution: 'DISMISSED' | 'CONFIRMED' | 'TIME_INVALIDATED', note?: string }
 *
 * Stamps the reviewer + verdict. The flag's subject user must be in the
 * caller's scope (managers can't dismiss flags from another team), and the
 * flag must currently be OPEN (re-resolving is a no-op 409 — the audit trail
 * is preserved by refusing the change).
 *
 * `TIME_INVALIDATED` is wired for a future hook that drops the matching
 * minutes from the user's TimeEntry. For now it lands as a verdict only —
 * no time is actually removed. Documenting this in the response keeps the
 * dashboard honest.
 */
const VALID_RESOLUTIONS = ['DISMISSED', 'CONFIRMED', 'TIME_INVALIDATED'] as const;
type FlagResolution = (typeof VALID_RESOLUTIONS)[number];

adminRouter.post('/flags/:id/resolve', requireAnyCapability(['flags.team.review', 'flags.workspace.review']), async (req, res, next) => {
  try {
    if (!req.scope || !req.user) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const resolution = typeof req.body?.resolution === 'string' ? req.body.resolution : '';
    if (!(VALID_RESOLUTIONS as readonly string[]).includes(resolution)) {
      return res.status(400).json({ error: 'invalid_resolution' });
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) || null : null;
    if (resolution === 'TIME_INVALIDATED' && !note) {
      return res.status(400).json({ error: 'missing_resolution_note' });
    }

    const existing = await prisma.activityFlag.findUnique({
      where: { id },
      include: { user: { select: { workspaceId: true } } },
    });
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (!req.scope.editUserIds.includes(existing.userId)) return res.status(403).json({ error: 'forbidden' });
    // A manager is in their own scope; their own flags are an admin's call.
    if (!req.scope.isAdmin && existing.userId === req.user.sub) {
      return res.status(403).json({ error: 'self_review_forbidden' });
    }
    if (existing.status !== 'OPEN') return res.status(409).json({ error: 'already_resolved', resolution: existing.resolution });

    const invalidatedMs = resolution === 'TIME_INVALIDATED' ? await calculateInvalidatedMs([existing]) : 0;

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.activityFlag.update({
        where: { id },
        data: {
          status: 'RESOLVED',
          resolution: resolution as FlagResolution,
          resolvedById: req.user!.sub,
          resolvedAt: new Date(),
          resolvedNote: note,
        },
      });
      if (resolution === 'TIME_INVALIDATED') {
        await tx.timeInvalidation.create({
          data: {
            workspaceId: existing.user.workspaceId,
            flagId: existing.id,
            userId: existing.userId,
            windowStart: existing.windowStart,
            windowEnd: existing.windowEnd,
            invalidatedById: req.user!.sub,
            reason: note!,
          },
        });
      }
      return row;
    });

    res.json({
      id: updated.id,
      status: updated.status,
      resolution: updated.resolution,
      resolvedAt: updated.resolvedAt ? updated.resolvedAt.toISOString() : null,
      resolvedNote: updated.resolvedNote,
      timeInvalidated: resolution === 'TIME_INVALIDATED',
      invalidatedMs,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * How much counted time invalidating these windows will remove: the counted
 * minutes of each user's resolved timeline inside the union of the windows,
 * minus what an earlier invalidation already removed. Overlapping flags count
 * each minute once, and a minute two entries both claim counts once.
 */
async function calculateInvalidatedMs(
  windows: ReadonlyArray<{ userId: string; windowStart: Date; windowEnd: Date }>,
): Promise<number> {
  if (windows.length === 0) return 0;
  const userIds = [...new Set(windows.map((w) => w.userId))];
  const start = new Date(Math.min(...windows.map((w) => w.windowStart.getTime())));
  const end = new Date(Math.max(...windows.map((w) => w.windowEnd.getTime())));
  const timeline = await loadTimelineWindow({ userIds, start, end });
  let total = 0;
  for (const userId of userIds) {
    const cuts = mergeIntervals(
      windows
        .filter((w) => w.userId === userId)
        .map((w) => ({ start: w.windowStart.getTime(), end: w.windowEnd.getTime() })),
    );
    const counted = piecesForUser(timeline.pieces, userId).filter(isCounted);
    total += unionMs(intersectIntervals(counted, cuts));
  }
  return total;
}

// ============================================================================
// Shifts CRUD (read = MANAGER+, write = ADMIN). Each user's `shiftId` is
// assigned via PATCH /v1/admin/users/:id (already extended above).
// ============================================================================

function serializeShift(s: {
  id: string;
  workspaceId: string;
  name: string;
  schedule: unknown;
  bufferMin: number;
  members: Array<{ id: string }>;
  createdAt: Date;
  updatedAt: Date;
}): ShiftDto {
  return {
    id: s.id,
    workspaceId: s.workspaceId,
    name: s.name,
    schedule: s.schedule as ShiftSchedule,
    bufferMin: s.bufferMin,
    memberCount: s.members.length,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}

/**
 * GET /v1/admin/shifts — list shifts visible to the caller.
 *
 * MANAGER+ see workspace shifts (they need them to know who's on what).
 * MEMBER is 403 — they have /v1/me/shift for their own.
 */
adminRouter.get('/shifts', requireCapability('shifts.read'), async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const shifts = await prisma.shift.findMany({
      where: { workspaceId: req.scope.workspaceId },
      include: { members: { select: { id: true } } },
      orderBy: { name: 'asc' },
    });
    res.json({ shifts: shifts.map(serializeShift) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/shifts', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const parsed = CreateShiftSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', detail: parsed.error.format() });
    }
    const shift = await prisma.shift.create({
      data: {
        workspaceId: req.scope.workspaceId,
        name: parsed.data.name,
        schedule: parsed.data.schedule,
        bufferMin: parsed.data.bufferMin,
      },
      include: { members: { select: { id: true } } },
    });
    res.status(201).json(serializeShift(shift));
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/shifts/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.shift.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    const parsed = PatchShiftSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', detail: parsed.error.format() });
    }
    const data: { name?: string; schedule?: ShiftSchedule; bufferMin?: number } = {};
    if (parsed.data.name !== undefined) data.name = parsed.data.name;
    if (parsed.data.schedule !== undefined) data.schedule = parsed.data.schedule;
    if (parsed.data.bufferMin !== undefined) data.bufferMin = parsed.data.bufferMin;
    const updated = await prisma.shift.update({
      where: { id },
      data,
      include: { members: { select: { id: true } } },
    });
    res.json(serializeShift(updated));
  } catch (err) {
    next(err);
  }
});

/**
 * DELETE /v1/admin/shifts/:id — drop a shift. Members' `shiftId` goes
 * NULL via Prisma onDelete: SetNull. Past TimeEntries that snapshotted
 * `shiftIdAtStart = this.id` keep that string (no FK) so audit history is
 * preserved even though the row is gone.
 */
adminRouter.delete('/shifts/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.shift.findUnique({ where: { id } });
    if (!existing || existing.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    await prisma.shift.delete({ where: { id } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Suppress unused-import warning for ShiftScheduleSchema until a future
// route consumes it directly (currently consumed inside CreateShift/Patch).
void ShiftScheduleSchema;

// ============================================================================
// Reopen an auto-approved manual-time request (ADMIN-only override).
// ============================================================================

const REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * POST /v1/admin/manual-time-requests/:id/reopen
 *
 * ADMIN override: take a request that was auto-approved by a manager-or-
 * above and flip it back to PENDING so the standard approver flow can
 * reject it. Only works if:
 *   - status === 'APPROVED' AND autoApproved === true (we don't reopen
 *     human-approved requests — those have a clear paper trail already)
 *   - decidedAt is within 24h (audit-safe window)
 *
 * Side effects:
 *   - DROPS the linked TimeEntry + its segments + its attendees (because
 *     the time is no longer trusted). The request itself stays as the
 *     audit record.
 *   - Clears decidedAt + decidedReason + timeEntryId. Sets autoApproved
 *     back to false.
 *   - status → PENDING so the regular /decide flow can act on it.
 *
 * Cross-workspace target → 404. Re-opening twice → 409 (status was
 * already PENDING).
 */
adminRouter.post('/manual-time-requests/:id/reopen', requireAdmin, async (req, res, next) => {
  try {
    if (!req.scope) return res.status(401).json({ error: 'unauthorized' });
    const id = req.params.id;
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const existing = await prisma.manualTimeRequest.findUnique({
      where: { id },
      include: { user: { select: { workspaceId: true } } },
    });
    if (!existing || existing.user.workspaceId !== req.scope.workspaceId) {
      return res.status(404).json({ error: 'not_found' });
    }
    if (existing.status !== 'APPROVED') {
      return res.status(409).json({ error: 'not_approved', status: existing.status });
    }
    if (!existing.autoApproved) {
      return res.status(409).json({ error: 'not_auto_approved' });
    }
    if (existing.decidedAt && Date.now() - existing.decidedAt.getTime() > REOPEN_WINDOW_MS) {
      return res.status(409).json({ error: 'reopen_window_expired' });
    }

    await prisma.$transaction(async (tx) => {
      // Drop the linked TimeEntry (segments + attendees cascade).
      if (existing.timeEntryId) {
        await tx.timeEntry.delete({ where: { id: existing.timeEntryId } }).catch(() => {
          /* already gone — race; nothing to do */
        });
      }
      await tx.manualTimeRequest.update({
        where: { id },
        data: {
          status: 'PENDING',
          version: { increment: 1 },
          autoApproved: false,
          decidedAt: null,
          decidedReason: null,
          decidedById: null,
          decisionSource: 'ADMIN_REOPEN',
          timeEntryId: null,
          approverId: null,
        },
      });
    });

    const reloaded = await prisma.manualTimeRequest.findUnique({
      where: { id },
      include: { attendees: true },
    });
    res.json({
      id: reloaded!.id,
      status: reloaded!.status,
      autoApproved: reloaded!.autoApproved,
    });
  } catch (err) {
    next(err);
  }
});
