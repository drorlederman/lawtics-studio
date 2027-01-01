import type { CaseKey, CaseRef } from './store';

/** פעולות שאפשר להפעיל בכפתור, בפקודה או במילים */
export const COMMANDS = ['draft', 'fix', 'docs', 'copy', 'cases', 'newCase', 'status', 'usage', 'more', 'help', 'human', 'join'] as const;
export type Command = (typeof COMMANDS)[number];

/** פתיחה מנומסת לפני הבקשה עצמה */
const ASK = '^(?:(?:בבקשה|נא|אפשר|אני רוצה|אני צריך|אני צריכה|רוצה|תוכל|תוכלי|היי|שלום)[\\s,]+)*';
const COPY = new RegExp(`${ASK}(?:להעביר|תעבירי?|העבר|העבירי|להעתיק|תעתיקי?|העתק|העתיקי)\\s.*(?:מסמכים|קבצים|הכו?ל|החומר)`);
const SWITCH = new RegExp(`${ASK}(?:(?:לעבור|תעבור|תעברי|עבור|עברי|נעבור)\\s+(?:אל\\s+ה|ל)תיק|(?:להחליף|תחליפי?|החלף|החליפי)\\s+(?:את\\s+ה)?תיק\\s*$)`);
const NEW_CASE = new RegExp(`${ASK}(?:לפתוח|תפתחי?|פתח|פתחי|ליצור|תיצור|תיצרי|צור|צרי)\\s+(?:לי\\s+)?תיק(?:\\s+חדש)?(?:\\s*$|\\s+(?:בשם|על שם|שנקרא)\\s|\\s*:)`);
/** רק שאלה על המכסה עצמה. "כמה זמן נשאר להגיש ערר" היא שאלה על התיק. */
const USAGE = /^(?:כמה (?:עוד )?(?:(?:מסמכים|תיקונים|סבבי תיקונים|קבצים) )?(?:נשארו?|ניצלתי|נוצלו?)(?: לי)?|(?:מה |כמה )?(?:המכסה|השימוש) שלי|(?:נתוני )?שימוש(?: ומכסה)?|מכסה)$/;
const DOCS = /^(אילו|איזה|מה ה)\s*(מסמכים|קבצים)(\s.*)?\s(יש|נמצאים|קראת|אצלך|בתיק|שמרת)/;

/** בקשה מוכרת במילים. null: צריך לברר, או שזו בקשה למסמך או לתיקון. */
export function intent(raw: string): Command | null {
  const text = raw.replace(/["'״׳?!.]/g, '').trim();
  if (text.length > 160) return null;
  if (COPY.test(text) && /תיק|לכאן|מכאן/.test(text)) return 'copy';
  if (text.length > 80) return null;
  if (SWITCH.test(text)) return 'cases';
  if (NEW_CASE.test(text)) return 'newCase';
  if (DOCS.test(text)) return 'docs';
  if (USAGE.test(text)) return 'usage';
  if (/^מה (המצב|הסטטוס)$/.test(text)) return 'status';
  if (/^(עזרה|תפריט|איך זה עובד|איך משתמשים|מה אתה (יודע|יכול)|מה אפשר לעשות)/.test(text)) return 'help';
  return null;
}

/** השם שנכתב בבקשה לפתוח תיק, אם נכתב */
export const newCaseName = (text: string) => (/תיק(?:\s+חדש)?(?:\s+(?:בשם|על שם|שנקרא)\s+|\s*:\s*)(.+)$/.exec(text)?.[1] ?? '').replace(/^["'״׳]+|["'״׳.]+$/g, '').trim();

const plain = (s: string) => s.replace(/["'״׳.,?!:()]/g, ' ').replace(/\s+/g, ' ').trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** דרכים לכתוב את שם התיק: "תיק נעמת" יכול להיכתב "נעמת", ו"התיק שלי" יכול להיכתב "לתיק שלי" */
function spellings(title: string): string[] {
  const t = plain(title);
  const bare = t.replace(/^ה?תיק /, '');
  if (bare === t) return [t];
  return bare === 'שלי' || bare.length < 3 ? [t, `תיק ${bare}`] : [t, bare];
}

export interface Mention {
  c: CaseRef;
  dir: 'to' | 'from' | null;
}

/** התיקים שהוזכרו בשמם, ואם נכתב "לתיק" או "מתיק". שם ארוך נבדק קודם, כדי ש"כהן" לא יתפוס את "כהן ובניו". */
export function mentions(text: string, cases: CaseRef[]): Mention[] {
  let rest = plain(text);
  const names = cases.flatMap((c) => spellings(c.title).map((name) => ({ c, name }))).filter((x) => x.name.length > 1);
  const out: Mention[] = [];
  for (const { c, name } of names.sort((a, b) => b.name.length - a.name.length)) {
    if (out.some((m) => m.c.caseId === c.caseId)) continue;
    const m = new RegExp(`(?:^|\\s)(ל|מ|ב|ש|אל\\s|של\\s|מתוך\\s)?ה?(?:תיק\\s)?(?:של\\s)?${esc(name)}(?![\\p{L}\\p{N}])`, 'u').exec(rest);
    if (!m) continue;
    rest = `${rest.slice(0, m.index)} | ${rest.slice(m.index + m[0].length)}`;
    const p = (m[1] ?? '').trim();
    out.push({ c, dir: !p ? null : p === 'ל' || p === 'אל' ? 'to' : 'from' });
  }
  return out;
}

/** מאיזה תיק ולאיזה תיק להעתיק, לפי מה שנכתב. מה שלא נכתב נשאר ריק, ושואלים עליו. */
export function copyRoute(text: string, cases: CaseRef[], current: CaseKey | null): { to?: CaseRef; from?: CaseRef } {
  const found = mentions(text, cases);
  const here = cases.find((c) => c.caseId === current?.caseId && c.orgId === current.orgId);
  const from = found.find((m) => m.dir === 'from')?.c ?? (/מכאן|מהתיק (הזה|הנוכחי)/.test(text) ? here : undefined);
  const to = found.find((m) => m.dir === 'to')?.c ?? found.find((m) => m.dir === null)?.c ?? (/לכאן|לתיק (הזה|הנוכחי)/.test(text) ? here : undefined);
  if (to && from) return to === from ? { to } : { to, from };
  // רק צד אחד נכתב: הצד השני הוא התיק שעובדים עליו עכשיו, אם הוא תיק אחר
  if (to) return here && here !== to ? { to, from: here } : { to };
  if (from) return here && here !== from ? { to: here, from } : { from };
  return here ? { to: here } : {};
}
