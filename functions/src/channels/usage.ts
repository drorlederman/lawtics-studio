import { UNITS, type Unit, type Usage } from '../lib/quotas';

/**
 * מסך השימוש והמכסה בצ'אט. מציג כמויות בלבד: לפי תנאי הבוטים של טלגרם לא מזכירים כאן מחיר או תשלום,
 * ועלות בדולרים היא נתון של מנהל המערכת.
 */
const LABELS: Record<Unit, string> = { drafts: 'מסמכים חדשים', edits: 'סבבי תיקונים', documents: 'קבצים שנשלחו לתיקים' };
const SHORT: Record<Unit, string> = { drafts: 'מסמכים חדשים', edits: 'סבבי תיקונים', documents: 'קבצים' };
const CELLS = 10;

/** שימוש שהתחיל תמיד נראה, ופס מלא מופיע רק כשהמכסה באמת נגמרה */
export function bar(used: number, limit: number): string {
  const full = used >= limit ? CELLS : used <= 0 ? 0 : Math.min(CELLS - 1, Math.max(1, Math.round((used / limit) * CELLS)));
  return '▰'.repeat(full) + '▱'.repeat(CELLS - full);
}

const left = (x: { used: number; limit: number }) => Math.max(0, x.limit - x.used);

/** notice: סיבה שבגללה אי אפשר להמשיך עכשיו גם אם נשארה מכסה */
export function usageText(u: Usage, notice = ''): string {
  const rows = UNITS.map((unit) => {
    const { used, limit } = u.units[unit];
    if (limit === null) return `${LABELS[unit]}: ${used} (ללא הגבלה)`;
    return `${LABELS[unit]}: ${used} מתוך ${limit}\n${bar(used, limit)} נשאר: ${left({ used, limit })}`;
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
