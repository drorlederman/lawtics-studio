import { describe, expect, it } from 'vitest';
import { bar, leftLine, usageText } from '../src/channels/usage';
import type { Usage } from '../src/lib/quotas';

const trial: Usage = { extra: false, units: { drafts: { used: 1, limit: 1 }, edits: { used: 1, limit: 3 }, documents: { used: 0, limit: 20 } } };
const open: Usage = { extra: false, units: { drafts: { used: 4, limit: null }, edits: { used: 0, limit: null }, documents: { used: 9, limit: null } } };

describe('usage screen', () => {
  it('shows a full bar only when the quota is used up, and any use at all', () => {
    expect(bar(0, 20)).toBe('▱'.repeat(10));
    expect(bar(1, 100)).toBe(`▰${'▱'.repeat(9)}`);
    expect(bar(99, 100)).toBe(`${'▰'.repeat(9)}▱`);
    for (const [u, l] of [[3, 3], [5, 3], [0, 0]]) expect(bar(u, l)).toBe('▰'.repeat(10));
  });

  it('says the quota is monthly, and that an addition to it is kept', () => {
    expect(usageText(trial)).toContain('סבבי תיקונים: 1 מתוך 3');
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
