import { UNITS, type Unit, type Usage } from '../lib/quotas';

/**
 * מסך השימוש והמכסה בצ'אט. מציג כמויות בלבד: לפי תנאי הבוטים של טלגרם לא מזכירים כאן מחיר או תשלום,
 * ועלות בדולרים היא נתון של מנהל המערכת.
 */
const LABELS: Record<Unit, string> = { drafts: 'מסמכים חדשים', edits: 'סבבי תיקונים', documents: 'קבצים שנשלחו לתיקים' };
const SHORT: Record<Unit, string> = { drafts: 'מסמכים חדשים', edits: 'סבבי תיקונים', documents: 'קבצים' };

/** שימוש שהתחיל תמיד נראה, ו-100% מופיע רק כשהמכסה באמת נגמרה */
export function percent(used: number, limit: number): number {
  if (used >= limit) return 100;
  return used <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((used / limit) * 100)));
}

const left = (x: { used: number; limit: number }) => Math.max(0, x.limit - x.used);

/** notice: סיבה שבגללה אי אפשר להמשיך עכשיו גם אם נשארה מכסה */
export function usageText(u: Usage, notice = ''): string {
  const rows = UNITS.map((unit) => {
    const { used, limit } = u.units[unit];
    if (limit === null) return `${LABELS[unit]}: ${used} (ללא הגבלה)`;
    return `${LABELS[unit]}: נוצלו ${percent(used, limit)}% (${used} מתוך ${limit})`;
  });
  const limited = UNITS.some((unit) => u.units[unit].limit !== null);
  return [
    'השימוש שלך החודש',
    ...rows,
    ...(limited ? [`המכסה מתחדשת בתחילת כל חודש.${u.extra ? ' מה שנוסף לה ולא נוצל נשמר.' : ''}`] : []),
    ...(notice ? [`שימו לב: ${notice}`] : []),
  ].join('\n\n');
}

/** שורה אחת ל"מה המצב?". ריקה כשאין הגבלה. */
export function leftLine(u: Usage): string {
  const parts = UNITS.flatMap((unit) => {
    const { used, limit } = u.units[unit];
    return limit === null ? [] : [`${SHORT[unit]}: ${left({ used, limit })}`];
  });
  return parts.length ? `נשאר במכסה: ${parts.join(', ')}` : '';
}
