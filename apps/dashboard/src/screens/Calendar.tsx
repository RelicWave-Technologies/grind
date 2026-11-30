import './calendar.css';
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouteContext } from '@tanstack/react-router';
import { CalendarDays, ChevronLeft, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { EARLY_LOGOUT_FULL_DAY_MINUTES, EARLY_LOGOUT_HALF_DAY_MINUTES } from '@grind/types';
import { api } from '../lib/api';
import { hasCapability } from '../lib/auth';
import { todayKey, fmtDayLabel, monthBounds } from '../lib/format';
import { addMonths } from '../lib/reportRange';
import { leaveBalanceQuery, leaveCalendarQuery, leavePolicyQuery, myLeaveRequestsQuery } from '../lib/queries';
import type {
  HolidayDto,
  LeaveAwayDay,
  LeaveBalanceResponse,
  LeaveCalendarResponse,
  LeavePolicyResponse,
  LeaveRequestDto,
  LeaveBalanceRow,
} from '../lib/types';
import {
  Page,
  PageHeader,
  Toolbar,
  Button,
  IconButton,
  Card,
  StatRow,
  Stat,
  Table,
  THead,
  Tbody,
  Tr,
  Th,
  Td,
  Tag,
  Avatar,
  AvatarGroup,
  Identity,
  Field,
  Input,
  Select,
  Banner,
  Modal,
  EmptyState,
  Skeleton,
  SkeletonTable,
  Tabs,
} from '../ui';

/**
 * Calendar — company holidays, who is away, and a person's paid-leave balance.
 *
 * Composed from the shared "Quiet Datasheet" kit, like the other pages: the KPI
 * strip is the kit's StatRow (which cycles the Figma block pastels across its
 * tiles), the tables and tags are kit primitives, and this file contributes
 * layout only.
 *
 * The month grid is the one pattern the kit has no primitive for, so it lives
 * in calendar.css — built entirely from --ui-* tokens, no bespoke colour, type,
 * radius or shadow. Its own palette is borrowed from the same block pastels the
 * StatRow uses, so a lime holiday on the grid and a lime tile above it are the
 * same lime.
 *
 * Every amount is a day on the 0.5 grid, the same unit the API, the ledger and
 * the month-end report use, so nothing converts on the way to the eye.
 */

/** Render a day amount the way the rest of the product does: "1", "0.5", "2.5". */
function days(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

const PORTION_LABEL: Record<string, string> = {
  FULL: 'Full day',
  FIRST_HALF: 'First half',
  SECOND_HALF: 'Second half',
};

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Turn an API error code into something a person can act on. */
const ERROR_TEXT: Record<string, string> = {
  invalid_range: 'Check the dates — the end cannot be before the start.',
  holiday_exists: 'There is already a holiday on that date.',
  forbidden: 'You do not have permission to do that.',
};

function humanError(message: string): string {
  return ERROR_TEXT[message] ?? message;
}

/**
 * Where a request stands, in the words a person would use.
 *
 * A pending request that Lark owns is NOT "waiting for Timo" — nothing here
 * will ever decide it, and showing a bare PENDING chip invites people to wait
 * on a screen that is never going to change. Say where it actually is.
 */
function requestStanding(r: LeaveRequestDto): { label: string; status: 'success' | 'danger' | 'warn' | 'neutral' } {
  if (r.status === 'APPROVED') {
    return { label: r.decisionSource === 'LARK_APPROVAL' ? 'Approved in Lark' : 'Approved', status: 'success' };
  }
  if (r.status === 'REJECTED') {
    return { label: r.decisionSource === 'LARK_APPROVAL' ? 'Declined in Lark' : 'Declined', status: 'danger' };
  }
  if (r.status === 'CANCELLED') return { label: 'Cancelled', status: 'neutral' };
  return r.larkInstanceCode
    ? { label: 'Waiting in Lark', status: 'warn' }
    : { label: 'Waiting for approval', status: 'warn' };
}

/** Somebody on the calendar, with enough to draw a face. */
interface CalendarPerson {
  userId: string;
  name: string;
  avatarUrl: string | null;
}

/** Somebody away on a given day, ready to render. */
export interface AwayPerson extends LeaveAwayDay, CalendarPerson {}

interface MonthCell {
  date: string;
  day: number;
  inMonth: boolean;
  weekend: boolean;
}

/** Six weeks of Monday-first cells covering `YYYY-MM`, with the spill days. */
function monthCells(month: string): MonthCell[] {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
  const first = new Date(Date.UTC(y!, m! - 1, 1));
  // getUTCDay is Sunday-0; shift so Monday starts the week.
  const lead = (first.getUTCDay() + 6) % 7;
  const start = new Date(first);
  start.setUTCDate(start.getUTCDate() - lead);

  const cells: MonthCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    cells.push({
      date: iso,
      day: d.getUTCDate(),
      inMonth: d.getUTCMonth() === m! - 1,
      weekend: dow === 0 || dow === 6,
    });
  }
  // Drop a trailing all-spill week so a short month does not render an empty row.
  return cells.slice(-7).every((c) => !c.inMonth) ? cells.slice(0, 35) : cells;
}

function monthName(month: string): string {
  const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
  return new Date(Date.UTC(y!, m! - 1, 1)).toLocaleDateString('en-GB', {
    month: 'long',
    timeZone: 'UTC',
  });
}

export function CalendarScreen() {
  const { me } = useRouteContext({ from: '/authed' });
  const tz = me.workspaceTimezone;
  const qc = useQueryClient();
  const isAdmin = hasCapability(me, 'policy.manage');
  const readsWorkspace = hasCapability(me, 'reports.workspace.read');

  const today = todayKey(tz);
  const [month, setMonth] = useState<string>(() => today.slice(0, 7));
  const { from, to } = useMemo(() => monthBounds(month), [month]);
  const cells = useMemo(() => monthCells(month), [month]);
  const [tab, setTab] = useState<'month' | 'holidays' | 'mine'>('month');

  const calendarQ = useQuery(leaveCalendarQuery<LeaveCalendarResponse>({ from, to }));
  const balanceQ = useQuery(leaveBalanceQuery<LeaveBalanceResponse>());
  const policyQ = useQuery(leavePolicyQuery<LeavePolicyResponse>());
  const mineQ = useQuery(myLeaveRequestsQuery<{ requests: LeaveRequestDto[] }>());

  const policy = policyQ.data;
  const data = calendarQ.data;

  // Without this a failed load rendered as an empty month, "No holidays this
  // month" and "You took 0 days" — indistinguishable from a quiet month.
  const loadQueries = [
    { q: calendarQ, label: 'the calendar' },
    { q: balanceQ, label: 'your balance' },
    { q: policyQ, label: 'the leave policy' },
    { q: mineQ, label: 'your leave requests' },
  ];
  const loadFailures = loadQueries.filter(({ q }) => q.isError).map(({ label }) => label);
  const retryFailed = () => {
    for (const { q } of loadQueries) if (q.isError) void q.refetch();
  };

  /** date -> the holiday that lands on it. */
  const holidayByDate = useMemo(() => {
    const map = new Map<string, HolidayDto>();
    for (const h of data?.holidays ?? []) map.set(h.date, h);
    return map;
  }, [data]);

  /**
   * date -> everyone away that day, and date -> everyone working from home.
   * Kept as two lists because they mean opposite things: the first is not
   * working, the second is — just not at the office.
   */
  const { awayByDate, wfhByDate, earlyByDate } = useMemo(() => {
    const away = new Map<string, AwayPerson[]>();
    const wfh = new Map<string, CalendarPerson[]>();
    const early = new Map<string, CalendarPerson[]>();
    if (!data) return { awayByDate: away, wfhByDate: wfh, earlyByDate: early };
    const users = new Map(data.users.map((u) => [u.id, u] as const));
    const person = (userId: string): CalendarPerson => ({
      userId,
      name: users.get(userId)?.name ?? 'Someone',
      avatarUrl: users.get(userId)?.avatarUrl ?? null,
    });
    for (const [userId, rows] of Object.entries(data.away)) {
      for (const row of rows) away.set(row.date, [...(away.get(row.date) ?? []), { ...row, ...person(userId) }]);
    }
    for (const [userId, dates] of Object.entries(data.wfh)) {
      for (const date of dates) wfh.set(date, [...(wfh.get(date) ?? []), person(userId)]);
    }
    for (const [userId, dates] of Object.entries(data.earlyLogout ?? {})) {
      for (const date of dates) early.set(date, [...(early.get(date) ?? []), person(userId)]);
    }
    // Stable order so the same faces sit in the same place every render.
    for (const list of [...away.values(), ...wfh.values(), ...early.values()]) list.sort((a, b) => a.name.localeCompare(b.name));
    return { awayByDate: away, wfhByDate: wfh, earlyByDate: early };
  }, [data]);

  const [dayOpen, setDayOpen] = useState<string | null>(null);

  /** 'September 2026' — every panel says which month it is showing. */
  const monthLabel = useMemo(() => {
    const [y, m] = month.split('-').map((n) => Number.parseInt(n, 10));
    return new Date(Date.UTC(y || 1970, (m || 1) - 1, 1))
      .toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }, [month]);

  /** Leave that touches the month on screen. A request spanning the month
   *  boundary belongs to both, so this is an overlap and not a start-date match. */
  const mineThisMonth = useMemo(
    () => (mineQ.data?.requests ?? []).filter((r) => r.startDate <= to && r.endDate >= from),
    [mineQ.data, from, to],
  );

  /** Balance charged for leave that touches the month on screen. A request
   *  straddling the boundary counts in both months, which is the honest answer
   *  when the tile is labelled with the month rather than pro-rated. */
  const takenThisMonth = useMemo(
    () => (mineQ.data?.requests ?? [])
      .filter((r) => r.status === 'APPROVED' && r.startDate <= to && r.endDate >= from)
      .reduce((sum, r) => sum + r.chargedDays, 0),
    [mineQ.data, from, to],
  );

  const awayCount = useMemo(
    () => Object.values(data?.away ?? {}).reduce((n, rows) => n + rows.length, 0),
    [data],
  );

  return (
    <Page className="cal-page">
      <PageHeader
        eyebrow="Time off"
        title="Leave"
        subtitle={`Company holidays, approved leave, work from home and paid-leave balances — ${tz.replace(/_/g, ' ')}.`}
        actions={
          /* Every panel below follows this, so it belongs to the page and not
             to one tab's card — where it used to sit, leaving the other three
             tabs with no way to change the month they were showing. */
          <Toolbar>
            <IconButton
              aria-label="Previous month"
              icon={<ChevronLeft />}
              onClick={() => setMonth(addMonths(month, -1))}
            />
            <span className="cal-month-label">{monthLabel}</span>
            <IconButton
              aria-label="Next month"
              icon={<ChevronRight />}
              onClick={() => setMonth(addMonths(month, 1))}
            />
            <Button variant="secondary" onClick={() => setMonth(today.slice(0, 7))}>
              Today
            </Button>
          </Toolbar>
        }
      />

      {loadFailures.length > 0 && (
        <Banner
          status="danger"
          action={
            <Button variant="secondary" size="sm" onClick={retryFailed}>
              Retry
            </Button>
          }
        >
          Couldn’t load {loadFailures.join(', ')}. What is shown below may be incomplete.
        </Banner>
      )}

      {/* Two scopes sit in this row and used to look alike: the balance is a
          running total, the rest belong to the month on screen. Every hint now
          says which, because a number whose scope you have to guess is worse
          than no number. */}
      <StatRow>
        <Stat
          label="Leave left"
          value={balanceQ.data ? days(balanceQ.data.leftDays ?? balanceQ.data.balance.balanceDays) : '—'}
          unit="days"
          hint={
            policy
              ? `Running total · accrues ${days(policy.policy.monthlyAccrualDays)} a month`
              : 'Running total'
          }
        />
        <Stat
          label="You took"
          value={days(takenThisMonth)}
          unit="days"
          hint={monthLabel}
        />
        <Stat
          label="Holidays"
          value={data ? String(data.holidays.length) : '—'}
          hint={monthLabel}
        />
        <Stat
          label="Days away"
          value={data ? days(awayCount) : '—'}
          // The calendar answers in the caller's scope, so "everyone" is only
          // true for an admin. A manager reading it as the whole company would
          // be reading their own team's number.
          hint={`${monthLabel} · ${readsWorkspace ? 'everyone' : 'you and your team'}`}
        />
      </StatRow>

      <Tabs
        items={[
          { value: 'month' as const, label: 'Month' },
          { value: 'holidays' as const, label: 'Company holidays' },
          { value: 'mine' as const, label: 'My leave' },
        ]}
        value={tab}
        onChange={setTab}
      />

      {tab === 'month' && (
        <Card>
          {calendarQ.isLoading ? (
            <Skeleton h={520} radius={10} />
          ) : (
            <div className="cal-scroll">
              <div className="cal-grid" role="grid" aria-label={`${monthName(month)} ${month.slice(0, 4)}`}>
                {DOW.map((d) => (
                  <div key={d} className="cal-dow" role="columnheader">
                    {d}
                  </div>
                ))}
                {cells.map((cell) => (
                  <DayCell
                    key={cell.date}
                    cell={cell}
                    isToday={cell.date === today}
                    holiday={holidayByDate.get(cell.date) ?? null}
                    away={awayByDate.get(cell.date) ?? []}
                    wfh={wfhByDate.get(cell.date) ?? []}
                    early={earlyByDate.get(cell.date) ?? []}
                    onOpen={() => setDayOpen(cell.date)}
                  />
                ))}
              </div>
            </div>
          )}

          <div className="cal-legend">
            <LegendItem kind="holiday" label="Company holiday" />
            <LegendItem kind="paid" label="Paid leave" />
            <LegendItem kind="unpaid" label="Unpaid leave" />
            <LegendItem kind="wfh" label="Working from home" />
            <LegendItem kind="early" label="Early log-out" />
            <LegendItem kind="off" label="Weekend" />
          </div>
        </Card>
      )}

      <DayModal
        date={dayOpen}
        away={dayOpen ? (awayByDate.get(dayOpen) ?? []) : []}
        wfh={dayOpen ? (wfhByDate.get(dayOpen) ?? []) : []}
        early={dayOpen ? (earlyByDate.get(dayOpen) ?? []) : []}
        holiday={dayOpen ? (holidayByDate.get(dayOpen) ?? null) : null}
        tz={tz}
        onClose={() => setDayOpen(null)}
      />

      {tab === 'holidays' && (
        <HolidaysPanel
          holidays={data?.holidays ?? []}
          loading={calendarQ.isLoading}
          canEdit={isAdmin}
          onChanged={() => qc.invalidateQueries({ queryKey: ['leave'] })}
        />
      )}

      {tab === 'mine' && (
        <MyLeavePanel
          requests={mineThisMonth}
          monthLabel={monthLabel}
          loading={mineQ.isLoading}
          statement={balanceQ.data?.statement ?? []}
          decidedInLark={policy ? !policy.decidesInTimo : false}
        />
      )}
    </Page>
  );
}

// ---------------------------------------------------------------------------

function LegendItem({ kind, label }: { kind: string; label: string }) {
  return (
    <span className="cal-legend__item">
      <span className={`cal-legend__swatch cal-legend__swatch--${kind}`} />
      {label}
    </span>
  );
}

/** Faces shown on a cell before the rest collapse into +N. */
const MAX_FACES = 3;

function DayCell({
  cell,
  isToday,
  holiday,
  away,
  wfh,
  early,
  onOpen,
}: {
  cell: MonthCell;
  isToday: boolean;
  holiday: HolidayDto | null;
  away: AwayPerson[];
  wfh: CalendarPerson[];
  early: CalendarPerson[];
  onOpen: () => void;
}) {
  const classes = ['cal-day'];
  if (!cell.inMonth) classes.push('cal-day--outside');
  // A holiday paints its own cell, so it must not also read as quiet ground.
  if (cell.weekend && !holiday) classes.push('cal-day--off');

  const interactive = holiday !== null || away.length > 0 || wfh.length > 0 || early.length > 0;
  if (interactive) classes.push('cal-day--open');

  const label = `${cell.date}${holiday ? `, ${holiday.name}` : ''}${
    away.length ? `, ${away.length} away` : ''
  }${wfh.length ? `, ${wfh.length} working from home` : ''}${early.length ? `, ${early.length} early log-out` : ''}`;

  return (
    <div
      className={classes.join(' ')}
      role="gridcell"
      // Only a day with something on it is clickable; an empty cell that
      // highlights and then opens an empty dialog is a small betrayal.
      {...(interactive
        ? {
            tabIndex: 0,
            'aria-label': label,
            onClick: onOpen,
            onKeyDown: (e: React.KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpen();
              }
            },
          }
        : { 'aria-label': cell.date })}
    >
      <span className={`cal-daynum${isToday ? ' cal-daynum--today' : ''}`}>{cell.day}</span>

      {holiday && (
        <span className="cal-mark cal-mark--holiday" title={holiday.name}>
          {holiday.name}
        </span>
      )}

      {/* Faces are for people who are away; somebody at home is working, so
          they get a chip of their own rather than a face in the same row. */}
      {wfh.length > 0 && (
        <span className="cal-mark cal-mark--wfh" title={wfh.map((p) => p.name).join(', ')}>
          WFH · {wfh.length === 1 ? wfh[0]!.name : `${wfh.length} people`}
        </span>
      )}

      {/* Left early with permission: working, but on fewer hours that day. */}
      {early.length > 0 && (
        <span className="cal-mark cal-mark--early" title={early.map((p) => p.name).join(', ')}>
          Early out · {early.length === 1 ? early[0]!.name : `${early.length} people`}
        </span>
      )}

      {away.length > 0 && (
        <span className="cal-faces">
          <AvatarGroup max={MAX_FACES} size={24}>
            {away.map((a) => (
              <Avatar
                key={`${a.date}-${a.userId}`}
                name={a.name}
                src={a.avatarUrl ?? undefined}
                size={24}
                title={`${a.name} — ${PORTION_LABEL[a.portion ?? 'FULL']}`}
              />
            ))}
          </AvatarGroup>
        </span>
      )}
    </div>
  );
}

/** Everyone away on one day, and everyone working from home. */
function DayModal({
  date,
  away,
  wfh,
  early,
  holiday,
  tz,
  onClose,
}: {
  date: string | null;
  away: AwayPerson[];
  wfh: CalendarPerson[];
  early: CalendarPerson[];
  holiday: HolidayDto | null;
  tz: string;
  onClose: () => void;
}) {
  const total = away.reduce((n, a) => n + (a.portion === 'FULL' ? 1 : 0.5), 0);
  return (
    <Modal
      open={date !== null}
      onClose={onClose}
      title={date ? fmtDayLabel(date, tz) : ''}
      description={
        holiday
          ? `${holiday.name} — paid for everyone, and it costs nobody any balance.`
          : away.length === 0
            ? 'Nobody is away.'
            : `${away.length} ${away.length === 1 ? 'person' : 'people'} away · ${days(total)} ${
                total === 1 ? 'day' : 'days'
              } in total`
      }
      actions={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      {away.length > 0 && (
        <Table density="compact">
          <THead>
            <Tr>
              <Th>On leave</Th>
              <Th>Portion</Th>
              <Th align="right">Days</Th>
            </Tr>
          </THead>
          <Tbody>
            {away.map((a) => (
              <Tr key={a.userId}>
                <Td>
                  <Identity
                    name={a.name}
                    avatar={<Avatar name={a.name} src={a.avatarUrl ?? undefined} size={24} />}
                    subtitle={a.kind === 'UNPAID_LEAVE' ? 'Unpaid' : undefined}
                  />
                </Td>
                <Td>{PORTION_LABEL[a.portion ?? 'FULL']}</Td>
                <Td align="right" mono>
                  {days(a.portion === 'FULL' ? 1 : 0.5)}
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
      )}
      {/* Its own group, not more rows of "away": these people are working. */}
      {wfh.length > 0 && (
        <Table density="compact">
          <THead>
            <Tr>
              <Th>Working from home</Th>
            </Tr>
          </THead>
          <Tbody>
            {wfh.map((p) => (
              <Tr key={p.userId}>
                <Td>
                  <Identity name={p.name} avatar={<Avatar name={p.name} src={p.avatarUrl ?? undefined} size={24} />} />
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
      )}
      {/* Approved in Lark to leave early: judged on 6h / 3h that day. */}
      {early.length > 0 && (
        <Table density="compact">
          <THead>
            <Tr>
              <Th>Early log-out</Th>
              <Th align="right">Full / half day</Th>
            </Tr>
          </THead>
          <Tbody>
            {early.map((p) => (
              <Tr key={p.userId}>
                <Td>
                  <Identity name={p.name} avatar={<Avatar name={p.name} src={p.avatarUrl ?? undefined} size={24} />} />
                </Td>
                <Td align="right" mono>
                  {EARLY_LOGOUT_FULL_DAY_MINUTES / 60}h / {EARLY_LOGOUT_HALF_DAY_MINUTES / 60}h
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
      )}
    </Modal>
  );
}

function HolidaysPanel({
  holidays,
  loading,
  canEdit,
  onChanged,
}: {
  holidays: HolidayDto[];
  loading: boolean;
  canEdit: boolean;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  /** Leaving the dialog must not leave a half-typed holiday behind it. */
  function closeModal() {
    setOpen(false);
    setDate('');
    setName('');
    setError(null);
  }

  const create = useMutation({
    mutationFn: () =>
      api<HolidayDto>('/v1/admin/leave/holidays', {
        method: 'POST',
        json: { date, name },
      }),
    onSuccess: () => {
      closeModal();
      onChanged();
    },
    onError: (e: Error) => setError(humanError(e.message)),
  });

  const [removeError, setRemoveError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api(`/v1/admin/leave/holidays/${id}`, { method: 'DELETE' }),
    onMutate: () => setRemoveError(null),
    onSuccess: onChanged,
    // A failed removal used to do nothing visible: the row just stayed.
    onError: (e: Error) => setRemoveError(humanError(e.message)),
  });

  if (loading) return <SkeletonTable rows={4} />;

  const canSubmit = Boolean(date && name.trim()) && !create.isPending;

  return (
    <>
      {canEdit && (
        <Toolbar>
          <Button icon={<Plus />} onClick={() => setOpen(true)}>
            Add a holiday
          </Button>
        </Toolbar>
      )}

      <Modal
        open={open}
        onClose={closeModal}
        title="Add a company holiday"
        description="Paid for everyone, and it never draws down anybody's balance."
        actions={
          <>
            <Button variant="secondary" onClick={closeModal}>
              Cancel
            </Button>
            <Button disabled={!canSubmit} onClick={() => create.mutate()}>
              Add holiday
            </Button>
          </>
        }
      >
        {error && <Banner status="danger">{error}</Banner>}
        <Field label="Date">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Name">
          <Input
            value={name}
            placeholder="Diwali"
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canSubmit) create.mutate();
            }}
          />
        </Field>
      </Modal>

      {removeError && <Banner status="danger">{removeError}</Banner>}

      {holidays.length === 0 ? (
        <EmptyState
          icon={<CalendarDays />}
          title="No holidays this month"
          description={canEdit ? 'Add one above — it is paid for everyone and costs nobody any balance.' : 'An admin sets these up.'}
        />
      ) : (
        <Card>
          <Table>
            <THead>
              <Tr>
                <Th>Date</Th>
                <Th>Name</Th>
                <Th>Applies to</Th>
                {canEdit && <Th align="right">·</Th>}
              </Tr>
            </THead>
            <Tbody>
              {holidays.map((h) => (
                <Tr key={h.id}>
                  <Td mono align="left">{h.date}</Td>
                  <Td>{h.name}</Td>
                  <Td>{h.teamName ?? 'Everyone'}</Td>
                  {canEdit && (
                    <Td align="right">
                      <Button
                        variant="ghost"
                        icon={<Trash2 />}
                        onClick={() => remove.mutate(h.id)}
                        disabled={remove.isPending}
                      >
                        Remove
                      </Button>
                    </Td>
                  )}
                </Tr>
              ))}
            </Tbody>
          </Table>
        </Card>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------

function MyLeavePanel({
  requests,
  monthLabel,
  loading,
  statement,
  decidedInLark,
}: {
  requests: LeaveRequestDto[];
  monthLabel: string;
  loading: boolean;
  statement: LeaveBalanceResponse['statement'];
  decidedInLark: boolean;
}) {
  return (
    <>
      <p className="cal-scope-note">
        Showing leave that falls in <strong>{monthLabel}</strong>. Use the month arrows above to
        look at another one.
      </p>

      {decidedInLark && (
        <Banner status="info">
          Leave is applied for and approved in Lark, exactly as it always has been. Timo mirrors what
          Lark decided, usually within ten minutes, and keeps the balance — the one thing Lark does
          not track.
        </Banner>
      )}

      {loading ? (
        <SkeletonTable rows={4} />
      ) : requests.length === 0 ? (
        <EmptyState
          icon={<CalendarDays />}
          title="No leave yet"
          description={
            decidedInLark
              ? 'Anything you file in Lark shows up here once it is decided.'
              : 'No leave has been recorded for you.'
          }
        />
      ) : (
        <Card title="Your leave">
          <Table>
            <THead>
              <Tr>
                <Th>Dates</Th>
                <Th>Portion</Th>
                <Th align="right">Days</Th>
                <Th>Status</Th>
              </Tr>
            </THead>
            <Tbody>
              {requests.map((r) => (
                <Tr key={r.id}>
                  <Td mono align="left">
                    {r.startDate === r.endDate ? r.startDate : `${r.startDate} → ${r.endDate}`}
                  </Td>
                  <Td>{PORTION_LABEL[r.portion]}</Td>
                  <Td align="right" mono>
                    {days(r.chargedDays)}
                  </Td>
                  <Td>
                    <Tag status={requestStanding(r).status}>{requestStanding(r).label}</Tag>
                  </Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        </Card>
      )}

      {statement.length > 0 && (
        <Card title="Balance statement">
          <Table density="compact">
            <THead>
              <Tr>
                <Th>Date</Th>
                <Th>Entry</Th>
                <Th align="right">Change</Th>
              </Tr>
            </THead>
            <Tbody>
              {statement.map((e, i) => (
                <Tr key={`${e.effectiveOn}-${i}`}>
                  <Td mono align="left">{e.effectiveOn}</Td>
                  <Td>{e.reason ?? e.kind}</Td>
                  <Td align="right" mono>
                    {e.days > 0 ? `+${days(e.days)}` : days(e.days)}
                  </Td>
                </Tr>
              ))}
            </Tbody>
          </Table>
        </Card>
      )}
    </>
  );
}


/**
 * Everything about one person's leave in one place: how much they get, from
 * when, whether the last Saturday is off, how the attendance rules treat them,
 * and — optionally — days added or taken away by hand.
 *
 * The added/removed days are a ledger entry with a reason, never an edit of the
 * balance itself, so the statement can always say how a number got there.
 */
function isHalfStep(n: number): boolean {
  return Number.isFinite(n) && Number.isInteger(n * 2);
}

export function EditMemberModal({
  row, month, onClose, onSaved,
}: { row: LeaveBalanceRow | null; month: string; onClose: () => void; onSaved: () => void }) {
  const [rate, setRate] = useState('');
  const [joined, setJoined] = useState('');
  const [saturday, setSaturday] = useState<'inherit' | 'on' | 'off'>('inherit');
  const [change, setChange] = useState('');
  const [why, setWhy] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!row) return;
    setRate(row.accrualDays === null ? '' : String(row.accrualDays));
    setJoined(row.joinedOnSet ? row.accrualStart : '');
    setSaturday(row.lastSaturdayOff === null ? 'inherit' : row.lastSaturdayOff ? 'on' : 'off');
    setChange('');
    setWhy('');
    setError(null);
  }, [row]);

  const changeDays = change.trim() === '' ? 0 : Number(change);
  // The API only takes half-day steps (and 0–31 for the monthly rate). Check
  // here: the PATCH commits before the adjustment is sent, so a "0.3" used to
  // save the rate and then fail half-way; a non-number rate was sent as null
  // (JSON has no NaN) and silently reset the person to the company default.
  const rateNumber = Number(rate);
  const rateInvalid = rate.trim() !== '' && (!isHalfStep(rateNumber) || rateNumber < 0 || rateNumber > 31);
  const changeStepInvalid = !isHalfStep(changeDays);
  const changeInvalid = changeStepInvalid || (changeDays !== 0 && why.trim() === '');

  const save = useMutation({
    mutationFn: async () => {
      await api(`/v1/admin/leave/members/${row!.userId}`, {
        method: 'PATCH',
        json: {
          accrualDays: rate.trim() === '' ? null : Number(rate),
          joinedOn: joined.trim() === '' ? null : joined,
          lastSaturdayOff: saturday === 'inherit' ? null : saturday === 'on',
        },
      });
      if (changeDays !== 0) {
        await api('/v1/admin/leave/adjust', {
          method: 'POST',
          // Dated to the month on screen, so it lands where the reader is looking.
          json: { userId: row!.userId, days: changeDays, effectiveOn: `${month}-01`, reason: why.trim() },
        });
      }
    },
    onSuccess: () => { onSaved(); onClose(); },
    onError: (e: Error) => {
      setError(humanError(e.message));
      // The member PATCH may have landed before the adjustment failed.
      onSaved();
    },
  });

  return (
    <Modal
      open={row !== null}
      onClose={onClose}
      title={row ? row.name : ''}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button disabled={save.isPending || changeInvalid || rateInvalid} onClick={() => save.mutate()}>Save</Button>
        </>
      }
    >
      {error && <Banner status="danger">{error}</Banner>}
      <Field label="Leave per month" hint="Empty = company default." error={rateInvalid ? 'Use half-day steps between 0 and 31.' : undefined}>
        <Input type="number" step="0.5" min="0" value={rate} placeholder="default"
               onChange={(e) => setRate(e.target.value)} />
      </Field>
      <Field label="Joined on" hint="Leave starts from this date.">
        <Input type="date" value={joined} onChange={(e) => setJoined(e.target.value)} />
      </Field>
      <Field label="Last Saturday of the month">
        <Select value={saturday} onChange={(e) => setSaturday(e.target.value as typeof saturday)}>
          <option value="inherit">Company default</option>
          <option value="on">Off</option>
          <option value="off">Working day</option>
        </Select>
      </Field>
      <Field label="Add or remove days" hint="Optional. 1 adds a day, -0.5 removes half." error={changeStepInvalid ? 'Use half-day steps, like 1 or -0.5.' : undefined}>
        <Input type="number" step="0.5" value={change} placeholder="0"
               onChange={(e) => setChange(e.target.value)} />
      </Field>
      {changeDays !== 0 && !Number.isNaN(changeDays) && (
        <Field label="Why" hint="Required when adding or removing days.">
          <Input value={why} placeholder="e.g. Opening balance from before Timo"
                 onChange={(e) => setWhy(e.target.value)} />
        </Field>
      )}
    </Modal>
  );
}
