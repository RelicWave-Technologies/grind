import ExcelJS from 'exceljs';
import { EARLY_LOGOUT_FULL_DAY_MINUTES, EARLY_LOGOUT_HALF_DAY_MINUTES, minToHhmm } from '@grind/types';
import {
  leaveCounts,
  monthPerformanceGridRows,
  monthPerformanceLeavePairs,
  monthPerformanceSummaryPairs,
  salaryCutDays,
  payableDays,
  averageWorkMinutes,
  fmtMinutes,
  earnedParts,
  sheetCode,
  sheetWhy,
  type SheetCode,
  type MonthPerformanceDay,
  type MonthPerformanceReport,
} from './monthPerformance';

/**
 * The month performance report as a real .xlsx workbook, styled to DESIGN.md.
 *
 * The grid itself is `monthPerformanceGridRows`, the same six rows the CSV
 * writes, so neither export can grow a column the other lacks. What this adds
 * is the part a CSV cannot carry.
 *
 * ## The design system, applied to a spreadsheet
 *
 * DESIGN.md is a monochrome editorial frame interrupted by oversized pastel
 * colour blocks, and a month grid turns out to be an unusually good fit for it:
 * the chrome — every label, every clock reading, every heading — is pure black
 * ink on pure white canvas, and the one place colour appears is the Status row,
 * where each day becomes its own small block of lime, cream, pink or lilac.
 * Read at a distance the sheet is a band of colour per person; read up close it
 * is black text on white paper.
 *
 * Three rules from DESIGN.md do most of the work here:
 *
 *   - **No mid-grey text.** Hierarchy comes from weight and size, never from a
 *     softer grey. Weekday labels and captions are black, just smaller and
 *     lighter, which is why this file has no `999999` anywhere.
 *   - **No colour outside the block palette.** The status fills are the
 *     documented `block-*` tokens and nothing else — no red for absence, no
 *     green for present. Colour marks a category, it does not grade it.
 *   - **No shadows; hairlines instead.** Blocks are separated by a 1px
 *     `hairline` rule, the same device DESIGN.md uses for pricing cards.
 *
 * Mono is taxonomy: day numbers, weekdays, clock readings and the count strip
 * are all set in the mono face, uppercase where they are labels. The sans face
 * is reserved for a person's name and the sheet title.
 *
 * Three sheets, because three different questions get asked of this report:
 * "Month Performance" is the per-person grid HR already knows how to read,
 * "Summary" is one row per person for the question the grid answers slowly
 * (who was in, and how much), and "Legend" spells out codes that are only
 * obvious to somebody who already knows them.
 */

// ---------------------------------------------------------------------------
// DESIGN.md tokens
// ---------------------------------------------------------------------------

/** `{colors.*}`, as the ARGB strings ExcelJS wants. */
const INK = 'FF000000';
const CANVAS = 'FFFFFFFF';
const HAIRLINE = 'FFE6E6E6';
const HAIRLINE_SOFT = 'FFF1F1F1';
const SURFACE_SOFT = 'FFF7F7F5';
const BLOCK_LIME = 'FFDCEEB1';
const BLOCK_LILAC = 'FFC5B0F4';
const BLOCK_CREAM = 'FFF4ECD6';
const BLOCK_MINT = 'FFC8E6CD';
const BLOCK_CORAL = 'FFF3C9B6';
const BLOCK_PINK = 'FFEFD4D4';

/**
 * `figmaSans` / `figmaMono` are proprietary, so DESIGN.md's documented
 * open-source substitutes are used. A spreadsheet cannot carry a fallback
 * stack the way CSS can — Excel silently substitutes a missing face — so the
 * second name is what most machines will actually render.
 */
const SANS = 'Inter';
const MONO = 'JetBrains Mono';

/**
 * Status fills, drawn only from `{colors.block-*}` plus the two neutral
 * surfaces. Ink stays black on every one of them: DESIGN.md carries meaning in
 * the surface, not in coloured type.
 *
 * The assignment is by category, not by judgement — `A` is not a red warning,
 * it is simply a different block from `P`. Days off share the quiet neutrals so
 * the eye reads them as background rather than as events.
 */
const CODE_FILL: Record<SheetCode, string> = {
  P: BLOCK_LIME,
  HD: BLOCK_CREAM,
  PL: BLOCK_MINT,
  // Half paid, half cut: it still cost salary, so it shares L's block; the
  // "½PL" in the cell says the other half was paid.
  '½PL': BLOCK_PINK,
  L: BLOCK_PINK,
  LWA: BLOCK_CORAL,
  HL: BLOCK_LILAC,
  WO: SURFACE_SOFT,
  '--': HAIRLINE_SOFT,
};

/** Wide enough for "Total Working Hours" without truncating it. */
const LABEL_COL_WIDTH = 21;
// Wide enough for "no leave" and a clock reading; the codes are three letters
// at most, so the month fits on a landscape page.
const DAY_COL_WIDTH = 9;

/** A masthead, then one block per person. */
const HEADER_ROWS = 3;
/** Two caption rows, then the six from `monthPerformanceGridRows` — seven
 *  once the attendance rules add their Remark row. */
const CAPTION_ROWS = 2;
const GRID_ROWS = 6;
const blockRows = (report: MonthPerformanceReport) => CAPTION_ROWS + GRID_ROWS + (report.rulesFrom ? 1 : 0);
/** Whitespace is DESIGN.md's section break. One blank row ran the blocks
 *  together; three lets each person read as their own panel. */
const BLANK_ROWS_BETWEEN_BLOCKS = 3;

/** Offsets within a block, from its first row. */
const IDENTITY_ROW = 0;
const META_ROW = 1;
const DAY_NUMBER_ROW = 2;
const WEEKDAY_ROW = 3;
const FIRST_DATA_ROW = 4;
const STATUS_ROW = 7;
const REMARK_ROW = 8;

/**
 * How far the identity caption runs before the count strip takes over.
 *
 * The strip carries the counts spelled out in full — "Leave Without Pay 0",
 * not "LWP 0" — which needs most of the sheet's width to sit on one line, so
 * the name and email give up a couple of columns they were not using.
 */
const CAPTION_SPLIT_COL = 10;

type Font = Partial<ExcelJS.Font>;

/** `{typography.*}`, as far as a spreadsheet can express them. */
const TYPE = {
  displayLg: { name: SANS, size: 18, bold: true, color: { argb: INK } } as Font,
  cardTitle: { name: SANS, size: 11, bold: true, color: { argb: INK } } as Font,
  body: { name: SANS, size: 10, color: { argb: INK } } as Font,
  /** figmaMono uppercase — eyebrows, captions, taxonomy. */
  eyebrow: { name: MONO, size: 8, bold: true, color: { argb: INK } } as Font,
  caption: { name: MONO, size: 7.5, color: { argb: INK } } as Font,
  /**
   * The per-person count strip. Two roles, not one: the label names a category
   * and the number is the answer, so the number is set larger and heavier and
   * the label stays quiet beside it. Same ink for both — DESIGN.md carries
   * hierarchy in weight, never in a softer grey.
   */
  countLabel: { name: MONO, size: 8, color: { argb: INK } } as Font,
  countValue: { name: MONO, size: 11, bold: true, color: { argb: INK } } as Font,
  /** The grid's own readings: clock times, durations, codes. */
  reading: { name: MONO, size: 8, color: { argb: INK } } as Font,
  readingStrong: { name: MONO, size: 8, bold: true, color: { argb: INK } } as Font,
};

const CENTRE: Partial<ExcelJS.Alignment> = { horizontal: 'center', vertical: 'middle' };

function mergeAcross(sheet: ExcelJS.Worksheet, row: number, from: number, to: number): void {
  if (to > from) sheet.mergeCells(row, from, row, to);
}

/** A 1px `{colors.hairline}` rule along the top of a row — DESIGN.md's only
 *  separator device, standing in for the shadows it does not use. */
function ruleAbove(sheet: ExcelJS.Worksheet, row: number, lastCol: number, colour = HAIRLINE): void {
  for (let c = 1; c <= lastCol; c++) {
    sheet.getRow(row).getCell(c).border = { top: { style: 'thin', color: { argb: colour } } };
  }
}

function fill(cell: ExcelJS.Cell, argb: string): void {
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

// ---------------------------------------------------------------------------
// Sheets
// ---------------------------------------------------------------------------

/**
 * The count strip as rich text: a quiet label, then the number it answers, set
 * larger and bolder so the eye lands on the figure rather than reading the line.
 *
 * Separated by space rather than by a bullet. With the numbers now carrying the
 * weight, a row of dots is scaffolding the type no longer needs — and DESIGN.md
 * reaches for whitespace before it reaches for a separator.
 */
function countsRichText(pairs: Array<[string, string]>): ExcelJS.CellRichTextValue {
  const richText: ExcelJS.RichText[] = [];
  // Every figure, zeros included: the same numbers in the same place for every
  // person is easier to scan down a sheet than a strip that changes shape.
  const shown = pairs;

  for (const [i, [label, value]] of shown.entries()) {
    if (i > 0) richText.push({ font: TYPE.countLabel, text: '      ' });
    // Thin space between label and figure: they are one unit, not two.
    richText.push({ font: TYPE.countLabel, text: `${label.toUpperCase()}\u2009 ` });
    richText.push({ font: TYPE.countValue, text: value });
  }
  return { richText };
}

function buildGridSheet(wb: ExcelJS.Workbook, report: MonthPerformanceReport): void {
  const sheet = wb.addWorksheet('Month Performance', {
    views: [{ state: 'frozen', xSplit: 1, ySplit: HEADER_ROWS }],
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    properties: { defaultRowHeight: 14 },
  });

  const dayCount = report.dates.length;
  const lastCol = dayCount + 1;
  sheet.getColumn(1).width = LABEL_COL_WIDTH;
  for (let i = 0; i < dayCount; i++) sheet.getColumn(i + 2).width = DAY_COL_WIDTH;

  // Masthead — display type over a mono eyebrow, on white canvas.
  sheet.addRow(['Month Performance']);
  sheet.addRow([
    [report.companyName, report.monthLabel, report.tz].filter(Boolean).join('   ·   ').toUpperCase(),
  ]);
  sheet.addRow([]);
  mergeAcross(sheet, 1, 1, Math.min(14, lastCol));
  mergeAcross(sheet, 2, 1, Math.min(14, lastCol));
  sheet.getRow(1).getCell(1).font = TYPE.displayLg;
  sheet.getRow(1).height = 26;
  sheet.getRow(2).getCell(1).font = TYPE.eyebrow;

  report.rows.forEach((row, index) => {
    const blockStart = HEADER_ROWS + index * (blockRows(report) + BLANK_ROWS_BETWEEN_BLOCKS) + 1;
    sheet.addRow([row.user.name]);
    sheet.addRow([
      [row.user.teamName, row.user.email].filter(Boolean).join('   ·   ').toUpperCase(),
    ]);
    for (const cells of monthPerformanceGridRows(report, row)) sheet.addRow(cells);
    for (let i = 0; i < BLANK_ROWS_BETWEEN_BLOCKS; i++) sheet.addRow([]);

    const at = (offset: number) => sheet.getRow(blockStart + offset);
    const splitAt = Math.min(CAPTION_SPLIT_COL, lastCol);

    // A hairline opens each person's block. DESIGN.md separates with rules and
    // whitespace, never with a shadow or a heavier band of colour.
    ruleAbove(sheet, blockStart + IDENTITY_ROW, lastCol);

    mergeAcross(sheet, blockStart + IDENTITY_ROW, 1, splitAt);
    at(IDENTITY_ROW).getCell(1).font = TYPE.cardTitle;
    at(IDENTITY_ROW).height = 21;

    mergeAcross(sheet, blockStart + META_ROW, 1, splitAt);
    at(META_ROW).getCell(1).font = TYPE.caption;

    // The month's counts sit opposite the name, in mono, as a taxonomy strip.
    if (lastCol > splitAt) {
      const cell = at(IDENTITY_ROW).getCell(splitAt + 1);
      cell.value = countsRichText(monthPerformanceSummaryPairs(report, row));
      mergeAcross(sheet, blockStart + IDENTITY_ROW, splitAt + 1, lastCol);
      cell.alignment = { horizontal: 'right', vertical: 'middle' };

      // The leave account on the line below, opposite the email: the days
      // above say what happened, this says what it did to the balance.
      const account = at(META_ROW).getCell(splitAt + 1);
      account.value = countsRichText(monthPerformanceLeavePairs(row));
      mergeAcross(sheet, blockStart + META_ROW, splitAt + 1, lastCol);
      account.alignment = { horizontal: 'right', vertical: 'middle' };
    }

    for (const offset of [DAY_NUMBER_ROW, WEEKDAY_ROW]) {
      const header = at(offset);
      for (let c = 1; c <= lastCol; c++) {
        header.getCell(c).font = offset === DAY_NUMBER_ROW ? TYPE.eyebrow : TYPE.caption;
        header.getCell(c).alignment = CENTRE;
      }
    }
    ruleAbove(sheet, blockStart + FIRST_DATA_ROW, lastCol, HAIRLINE_SOFT);

    // IN / OUT / WORK / Status — mono readings, black ink, centred. Only the
    // status row carries a surface colour.
    const byDate = new Map<string, MonthPerformanceDay>(row.days.map((d) => [d.date, d]));
    const lastRow = report.rulesFrom ? REMARK_ROW : STATUS_ROW;
    for (let offset = FIRST_DATA_ROW; offset <= lastRow; offset++) {
      const sheetRow = at(offset);
      const label = sheetRow.getCell(1);
      label.value = String(label.value ?? '').toUpperCase();
      label.font = TYPE.eyebrow;
      label.alignment = { horizontal: 'left', vertical: 'middle' };
      sheetRow.height = offset === STATUS_ROW ? 17 : 14;
      // "<7h · late 2" is wider than a day column: let the Why row wrap onto a
      // second line rather than clip, and only grow when a cell needs it.
      const wraps = offset === REMARK_ROW
        && report.dates.some((_, i) => String(sheetRow.getCell(i + 2).value ?? '').includes(' · '));
      if (wraps) sheetRow.height = 26;
      for (let i = 0; i < dayCount; i++) {
        const cell = sheetRow.getCell(i + 2);
        cell.alignment = wraps ? { ...CENTRE, wrapText: true } : CENTRE;
        cell.font = TYPE.reading;
        if (offset === STATUS_ROW) {
          const day = byDate.get(report.dates[i]!);
          fill(cell, CODE_FILL[day ? sheetCode(day) : '--']);
          cell.font = TYPE.readingStrong;
        }
      }
    }
  });
}

function buildSummarySheet(wb: ExcelJS.Workbook, report: MonthPerformanceReport): void {
  const sheet = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 1 }] });
  // The same six numbers as each block's strip, one row per person.
  sheet.columns = [
    { header: 'Name', key: 'name', width: 26 },
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Dept.', key: 'team', width: 24 },
    { header: 'Present', key: 'present', width: 10 },
    { header: 'Half day', key: 'halfDay', width: 10 },
    { header: 'PL', key: 'pl', width: 7 },
    { header: 'Leave', key: 'leave', width: 9 },
    { header: 'LWA', key: 'lwa', width: 8 },
    { header: 'Late', key: 'late', width: 8 },
    { header: 'Avg hours', key: 'avg', width: 11 },
    { header: 'Manual time', key: 'manual', width: 12 },
    { header: 'Opening balance', key: 'opening', width: 16 },
    { header: 'Monthly leave', key: 'monthly', width: 14 },
    { header: 'Birthday leave', key: 'birthday', width: 15 },
    { header: 'Adjusted', key: 'other', width: 10 },
    { header: 'Paid leave', key: 'paid', width: 11 },
    { header: 'Closing balance', key: 'closing', width: 16 },
    { header: 'Unpaid days', key: 'cut', width: 12 },
    { header: 'Payable days', key: 'payable', width: 13 },
  ];

  // Column heads are mono uppercase — DESIGN.md's caption role.
  const head = sheet.getRow(1);
  head.height = 20;
  head.eachCell((cell) => {
    cell.value = String(cell.value ?? '').toUpperCase();
    cell.font = TYPE.eyebrow;
    cell.alignment = { vertical: 'middle' };
    cell.border = { bottom: { style: 'thin', color: { argb: HAIRLINE } } };
  });

  for (const row of report.rows) {
    const count = (code: SheetCode) => row.days.filter((d) => sheetCode(d) === code).length;
    const parts = row.leaveAccount ? earnedParts(row.leaveAccount) : null;
    const added = sheet.addRow({
      name: row.user.name,
      email: row.user.email,
      team: row.user.teamName ?? '',
      present: count('P'),
      halfDay: count('HD'),
      pl: leaveCounts(row.days).pl,
      leave: leaveCounts(row.days).leave,
      lwa: count('LWA'),
      late: row.totals.lateDays,
      avg: fmtMinutes(averageWorkMinutes(report, row)),
      manual: fmtMinutes(row.totals.manualMinutes),
      opening: row.leaveAccount?.opening ?? '',
      monthly: parts?.monthly ?? '',
      birthday: parts?.birthday ?? '',
      other: parts?.other ?? '',
      paid: row.leaveAccount?.paid ?? '',
      closing: row.leaveAccount?.closing ?? row.balanceDays ?? '',
      cut: salaryCutDays(row.totals),
      payable: payableDays(report, row),
    });
    added.eachCell((cell, col) => {
      cell.font = col <= 3 ? TYPE.body : TYPE.reading;
      if (col > 3) cell.alignment = { horizontal: 'center' };
      cell.border = { bottom: { style: 'thin', color: { argb: HAIRLINE_SOFT } } };
    });
  }
}

/** The codes are only obvious to somebody who already knows them. */
function buildLegendSheet(wb: ExcelJS.Workbook, report: MonthPerformanceReport): void {
  const sheet = wb.addWorksheet('Legend');
  sheet.getColumn(1).width = 12;
  sheet.getColumn(2).width = 62;

  sheet.addRow(['Legend']);
  sheet.getRow(1).getCell(1).font = TYPE.displayLg;
  sheet.getRow(1).height = 26;
  sheet.addRow([]);

  const legend: Array<[SheetCode, string]> = [
    ['P', 'Present — a full day'],
    ['HD', 'Half day — worked half, the other half was leave. When the balance paid that half, it counts ½ under PL'],
    ['PL', 'Paid leave — a full day of leave paid from the leave balance'],
    ['½PL', 'Half paid leave — a full day of leave: ½ day paid from the balance, ½ day unpaid. Counts ½ under PL and ½ under Leave'],
    ['L', 'Leave the balance could not pay for — those days are unpaid'],
    ['LWA', 'Leave without approval — absent with no approved leave. When the balance paid for the day, it also counts under PL'],
    ['HL', 'Company holiday'],
    ['WO', 'Weekly off'],
    ['--', 'No shift assigned'],
  ];
  for (const [code, means] of legend) {
    const row = sheet.addRow({});
    const swatch = row.getCell(1);
    swatch.value = code;
    fill(swatch, CODE_FILL[code]);
    swatch.font = TYPE.readingStrong;
    swatch.alignment = CENTRE;
    row.getCell(2).value = means;
    row.getCell(2).font = TYPE.body;
    row.height = 17;
  }

  if (report.rulesFrom) {
    sheet.addRow([]);
    const heading = sheet.addRow(['Why']);
    heading.getCell(1).font = TYPE.cardTitle;
    const why = (tag: Parameters<typeof sheetWhy>[1]['rule']) => sheetWhy(report, { rule: tag });
    const settings: NonNullable<typeof report.ruleMinutes> =
      report.ruleMinutes ?? { fullDay: 420, halfDay: 210, lateAllowed: 4, lateGrace: 30 };
    const reasons: Array<[string, string]> = [
      [why({ tag: 'SHORT_DAY', penaltyDays: 0.5 }), 'Worked less than a full day, so it counts as a half day'],
      [why({ tag: 'UNDER_MIN', penaltyDays: 1 }), 'Worked less than half a day, so it counts as leave'],
      ['WFH', 'Worked from home without an approved WFH request, so it counts as leave'],
      ['no leave', 'Absent and no leave was applied for'],
      ['unapproved', 'Absent; leave was applied for but not approved'],
      [
        'late 3',
        `The 3rd late arrival this month — punched in more than ${settings.lateGrace} min after shift start. ` +
          `The first ${settings.lateAllowed} are free; each one after is a half day. ` +
          `A half-day leave day is never late, and a day already cut for short hours is not counted as ` +
          `late — one cut a day`,
      ],
      [
        'early out',
        `Left early with an approved Lark Early Log-Out Request. That day ${minToHhmm(EARLY_LOGOUT_FULL_DAY_MINUTES)} ` +
          `is a full day and ${minToHhmm(EARLY_LOGOUT_HALF_DAY_MINUTES)} a half day`,
      ],
      [
        `${sheetWhy(report, { rule: { tag: 'SHORT_DAY', penaltyDays: 0.5, minMinutes: EARLY_LOGOUT_FULL_DAY_MINUTES } })} · early out`,
        `Left early with approval but worked under ${minToHhmm(EARLY_LOGOUT_FULL_DAY_MINUTES)}, so it counts as a half day`,
      ],
    ];
    if (settings.minimumsChange) {
      const c = settings.minimumsChange;
      const was = (tag: 'SHORT_DAY' | 'UNDER_MIN', min: number) => sheetWhy(report, { rule: { tag, penaltyDays: 1, minMinutes: min } });
      reasons.push([
        `${was('SHORT_DAY', c.fullDay)} · ${was('UNDER_MIN', c.halfDay)}`,
        `The minimums before ${c.from}: under ${minToHhmm(c.fullDay)} was a half day and under ` +
          `${minToHhmm(c.halfDay)} a leave. From ${c.from}: under ${minToHhmm(settings.fullDay)} and ` +
          `${minToHhmm(settings.halfDay)}. Each day shows the minimum it was judged on`,
      ]);
    }
    if (settings.sandwichFrom) {
      reasons.push([
        'sandwich',
        'A week off or holiday (or a run of them) between two working days both taken off in full ' +
          'counts as leave too, a day for each day off',
      ]);
    }
    for (const [word, means] of reasons) {
      const row = sheet.addRow([word, means]);
      row.getCell(1).font = TYPE.readingStrong;
      row.getCell(1).alignment = CENTRE;
      row.getCell(2).font = TYPE.body;
      row.height = 17;
    }
  }

  sheet.addRow([]);
  const notes = [
    'Hours are what Timo tracked — work, meetings and approved manual time —',
    'not the gap between Office In and Office Out. --:-- means no punch.',
    'Leave account: Opening + Monthly + Birthday (+ Adjusted) - Paid Leave = Closing.',
    'Leave the balance could not pay for is unpaid (full days 1, halves 0.5) — never a',
    'negative balance. Payable Days = days in the month so far - unpaid days.',
    'Avg Hours = every hour tracked in the month (a Sunday worked included) / days worked: P 1, HD 0.5, leave 0.',
    ...(report.rulesFrom
      ? [
          `Attendance rules apply from ${report.rulesFrom}. A day is cut once at most: if it is already`,
          'a half day for short hours, a late arrival that day is counted but not cut again.',
        ]
      : []),
  ];
  const firstNote = sheet.rowCount + 1;
  for (const note of notes) {
    const row = sheet.addRow(['', note]);
    row.getCell(2).font = TYPE.caption;
  }
  ruleAbove(sheet, firstNote, 2);
}

/** Render the workbook. Returns the bytes an HTTP response can send. */
export async function monthPerformanceXlsx(report: MonthPerformanceReport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Timo';
  wb.created = new Date(report.generatedAtMs);

  buildGridSheet(wb, report);
  buildSummarySheet(wb, report);
  buildLegendSheet(wb, report);

  // White canvas everywhere. Excel's default is an unpainted sheet that picks
  // up the viewer's own theme; DESIGN.md's ground is explicitly `{colors.canvas}`.
  for (const sheet of wb.worksheets) {
    sheet.views = sheet.views.map((v) => ({ ...v, showGridLines: false }));
    for (let r = 1; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      for (let c = 1; c <= Math.max(sheet.columnCount, 1); c++) {
        const cell = row.getCell(c);
        if (!cell.fill) fill(cell, CANVAS);
      }
    }
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}
