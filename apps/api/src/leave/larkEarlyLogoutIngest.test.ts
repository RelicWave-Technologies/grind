import { describe, expect, it } from 'vitest';
import { parseEarlyLogoutInstance } from './larkEarlyLogoutIngest';

/**
 * The Lark "Early Log-Out Request" form, in the shape the instance API returns
 * it: one `date` widget whose value is the start of the business day as an
 * instant (IST midnight is 18:30Z the day before), and a free-text reason.
 */
function form(date: string) {
  return JSON.stringify([
    { id: 'widget17913618979660001', name: 'Date', type: 'date', ext: null, value: date },
    { id: 'widget17913619352770001', name: 'Reason', type: 'input', ext: null, value: '  urgent kaam  ' },
  ]);
}

const KOLKATA = 'Asia/Kolkata';

describe('parseEarlyLogoutInstance', () => {
  it('reads the date on the workspace calendar, not off the UTC string', () => {
    const parsed = parseEarlyLogoutInstance(
      'A',
      { status: 'APPROVED', open_id: 'ou_x', start_time: '1795693739810', form: form('2026-11-25T18:30:00Z') },
      KOLKATA,
    );
    expect(parsed).toEqual({
      instanceCode: 'A',
      openId: 'ou_x',
      decision: 'APPROVED',
      date: '2026-11-26',
      reason: 'urgent kaam',
      appliedAtMs: 1795693739810,
    });
  });

  it('carries a withdrawn or rejected request so it stops counting', () => {
    const at = (status: string) =>
      parseEarlyLogoutInstance('A', { status, open_id: 'ou_x', form: form('2026-11-25T18:30:00Z') }, KOLKATA)?.decision;
    expect(at('REJECTED')).toBe('REJECTED');
    expect(at('CANCELED')).toBe('CANCELLED');
    expect(at('PENDING')).toBe('PENDING');
  });

  it('is null without a readable date', () => {
    expect(parseEarlyLogoutInstance('A', { status: 'APPROVED', open_id: 'ou_x', form: '[]' }, KOLKATA)).toBeNull();
    expect(parseEarlyLogoutInstance('A', { status: 'APPROVED', open_id: 'ou_x', form: 'not json' }, KOLKATA)).toBeNull();
  });
});
