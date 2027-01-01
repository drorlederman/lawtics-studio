import { describe, expect, it } from 'vitest';
import { GUEST_TERMS } from '../src/channels/guest';
import { addPlan } from '../src/billing/ledger';
import { parsePlans } from '../src/billing/plans';
import { mergeLimits, mergeUsed } from '../src/lib/guests';
import { allowance, trialState, DEFAULT_TRIAL, isGuest, parseLimits, parseTrial } from '../src/lib/quotas';

const none = parseLimits(undefined);

describe('allowance', () => {
  const stats = { trial: { drafts: 1 }, month: '2026-12', monthly: { drafts: 4 } };
  it('resets the trial every month, including counters from before the reset existed', () => {
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, stats, '2026-12')).toEqual({ used: 1, limit: 1 });
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, stats, '2027-01')).toEqual({ used: 0, limit: 1 });
    // פעילות אחרת בחודש החדש לא מקפיאה את המונה הישן
    const marked = { ...stats, month: '2027-01', trialMonth: '2026-12' };
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, marked, '2027-01')).toEqual({ used: 0, limit: 1 });
  });
  it('keeps what was bought across months, and never gives it back after it was used', () => {
    const bought = { drafts: 3 };
    // אחד חינם ושניים שנקנו נוצלו בדצמבר: בינואר נשארים אחד חינם ואחד שנקנה
    const dec = { trial: { drafts: 3 }, trialMonth: '2026-12' };
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, dec, '2026-12', bought)).toEqual({ used: 3, limit: 4 });
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, dec, '2027-01', bought)).toEqual({ used: 0, limit: 2 });
    // בינואר נוצל רק החינמי, ולכן בפברואר שוב נשארים שניים
    const jan = { trial: { drafts: 3 }, trialBase: { drafts: 2 }, trialMonth: '2027-01' };
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, jan, '2027-01', bought)).toEqual({ used: 1, limit: 2 });
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, jan, '2027-02', bought)).toEqual({ used: 0, limit: 2 });
    // גם אחרי כמה חודשים בלי שימוש
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, jan, '2027-09', bought)).toEqual({ used: 0, limit: 2 });
  });
  it('a refunded purchase leaves no debt, and a unit returned after the month changed is usable', () => {
    expect(trialState('drafts', { trial: { drafts: 3 }, trialMonth: '2026-12' }, '2027-01', 1, 0)).toEqual({ count: 0, base: 0 });
    const returned = { trial: { drafts: 1 }, trialBase: { drafts: 2 }, trialMonth: '2027-01' };
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, returned, '2027-01', { drafts: 2 })).toEqual({ used: 0, limit: 2 });
  });
  it('falls back to the trial default', () => {
    expect(allowance('edits', true, DEFAULT_TRIAL, none, stats, '2026-12')).toEqual({ used: 0, limit: 3 });
  });
  it('counts a regular user by month, without a limit unless one was set', () => {
    expect(allowance('drafts', false, DEFAULT_TRIAL, none, stats, '2026-12')).toEqual({ used: 4, limit: null });
    expect(allowance('drafts', false, DEFAULT_TRIAL, none, stats, '2027-01')).toEqual({ used: 0, limit: null });
  });
  it('adds what was bought on top of the trial, and ignores it for regular users', () => {
    expect(allowance('drafts', true, DEFAULT_TRIAL, none, stats, '2026-12', { drafts: 3 }).limit).toBe(4);
    expect(allowance('drafts', true, DEFAULT_TRIAL, parseLimits({ drafts: 2 }), stats, '2026-12', { drafts: 3 }).limit).toBe(5);
    expect(allowance('drafts', false, DEFAULT_TRIAL, none, stats, '2026-12', { drafts: 3 }).limit).toBeNull();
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
  for (const s of ['לא ייעוץ משפטי', 'נתוני שימוש', 'מחיקת כל המסמכים', '30 יום', 'נשמרים גם אצלה']) expect(t).toContain(s);
  expect(t).not.toMatch(/תשלום|מחיר|₪|לשלם/);
});

it('a limit set on the chat follows it to the account, and the stricter one wins', () => {
  const g = { ...none, drafts: 5, edits: 2 };
  expect(mergeLimits(g, null)).toEqual(g);
  expect(mergeLimits(g, { ...none, drafts: 3, monthlyUsd: 1 })).toEqual({ ...none, drafts: 3, edits: 2, monthlyUsd: 1 });
});

it('does not sell a plan without a positive price', () => {
  expect(parsePlans(undefined).every((p) => p.priceIls === null)).toBe(true);
  expect(parsePlans({ pack: { priceIls: 0 }, monthly: { priceIls: 99, drafts: 7 } }).map((p) => [p.priceIls, p.drafts])).toEqual([[null, 3], [99, 7]]);
  expect(addPlan({ drafts: 1 }, { drafts: 3, edits: 2 }, -1)).toEqual({ drafts: 0, edits: 0, documents: 0 });
});

it('usage carried over from a chat fills the free part only, never what is bought', () => {
  expect(mergeUsed(1, 0, 3)).toBe(1);
  expect(mergeUsed(1, 1, 1)).toBe(1);
  expect(mergeUsed(1, 4, 1)).toBe(4);
});
