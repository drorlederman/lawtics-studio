import { describe, expect, it } from 'vitest';
import { leftLine, percent, usageText } from '../src/channels/usage';
import type { Usage } from '../src/lib/quotas';

const trial: Usage = { extra: false, units: { drafts: { used: 1, limit: 1 }, edits: { used: 1, limit: 3 }, documents: { used: 0, limit: 20 } } };
const open: Usage = { extra: false, units: { drafts: { used: 4, limit: null }, edits: { used: 0, limit: null }, documents: { used: 9, limit: null } } };

describe('usage screen', () => {
  it('shows 100% only when the quota is used up, and any use at all', () => {
    expect([percent(0, 20), percent(2, 5), percent(1, 3)]).toEqual([0, 40, 33]);
    expect([percent(1, 1000), percent(999, 1000)]).toEqual([1, 99]);
    for (const [u, l] of [[3, 3], [5, 3], [0, 0]]) expect(percent(u, l)).toBe(100);
  });

  it('says the quota is monthly, and that an addition to it is kept', () => {
    expect(usageText(trial)).toContain('סבבי תיקונים: נוצלו 33% (1 מתוך 3)');
    expect(usageText(trial)).toContain('מתחדשת בתחילת כל חודש');
    expect(usageText(trial)).not.toContain('נשמר');
    expect(usageText({ ...trial, extra: true })).toContain('ולא נוצל נשמר');
  });

  it('shows use without a limit, and never a negative balance', () => {
    expect(usageText(open)).toContain('מסמכים חדשים: 4 (ללא הגבלה)');
    expect(usageText(open)).not.toContain('מתחדשת');
    expect(leftLine(open)).toBe('');
    expect(leftLine({ ...trial, units: { ...trial.units, drafts: { used: 4, limit: 2 } } })).toBe('נשאר במכסה: מסמכים חדשים: 0, סבבי תיקונים: 2, קבצים: 20');
  });

  it('says when something else stops the work, and never mentions a price', () => {
    expect(usageText(trial, 'עמוס היום')).toContain('שימו לב: עמוס היום');
    expect(usageText(trial)).not.toMatch(/תשלום|מחיר|₪|\$/);
  });
});
