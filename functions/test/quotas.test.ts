import { describe, expect, it } from 'vitest';
import { GUEST_TERMS } from '../src/channels/guest';
import { mergeLimits } from '../src/lib/guests';
import { allowance, DEFAULT_TRIAL, isGuest, parseLimits, parseTrial } from '../src/lib/quotas';

const none = parseLimits(undefined);

describe('allowance', () => {
  const stats = { trial: { drafts: 1 }, month: '2026-12', monthly: { drafts: 4 } };
  it('counts a trial for life and falls back to the trial default', () => {
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, stats, '2027-01')).toEqual({ used: 1, limit: 1 });
    expect(allowance('edits', true, DEFAULT_TRIAL, none, stats, '2027-01')).toEqual({ used: 0, limit: 3 });
  });
  it('counts a regular user by month, without a limit unless one was set', () => {
    expect(allowance('drafts', false, DEFAULT_TRIAL, none, stats, '2026-12')).toEqual({ used: 4, limit: null });
    expect(allowance('drafts', false, DEFAULT_TRIAL, none, stats, '2027-01')).toEqual({ used: 0, limit: null });
  });
  it('lets a personal limit win over the default, including zero', () => {
    expect(allowance('drafts', true, DEFAULT_TRIAL, parseLimits({ drafts: 7 }), stats, '2026-12').limit).toBe(7);
    expect(allowance('drafts', false, DEFAULT_TRIAL, parseLimits({ drafts: 0 }), stats, '2026-12').limit).toBe(0);
  });
});

describe('settings', () => {
  it('ignores invalid values', () => {
    expect(parseTrial({ drafts: -1, edits: 'x', documents: 0, enabled: false })).toEqual({ ...DEFAULT_TRIAL, documents: 0, enabled: false });
    expect(parseLimits({ drafts: '9', monthlyUsd: -2, blocked: 'yes' })).toEqual(none);
  });
  it('tells guests from accounts', () => {
    expect(isGuest('guest-abc')).toBe(true);
    expect(isGuest('AbC123')).toBe(false);
  });
});

it('guest terms disclose what is seen and kept, and never mention a price', () => {
  const t = GUEST_TERMS(1, 3);
  for (const s of ['לא ייעוץ משפטי', 'נתוני שימוש', '/delete', '30 יום', 'נשמרים גם אצלה']) expect(t).toContain(s);
  expect(t).not.toMatch(/תשלום|מחיר|₪|לשלם/);
});

it('a limit set on the chat follows it to the account, and the stricter one wins', () => {
  const g = { ...none, drafts: 5, edits: 2 };
  expect(mergeLimits(g, null)).toEqual(g);
  expect(mergeLimits(g, { ...none, drafts: 3, monthlyUsd: 1 })).toEqual({ ...none, drafts: 3, edits: 2, monthlyUsd: 1 });
});
