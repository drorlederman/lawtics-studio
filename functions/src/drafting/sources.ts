import { getStorage } from 'firebase-admin/storage';
import { db } from '../lib/firebase';
import { protocolForPrompt, type Protocol } from '../documents/protocol';

export interface Source {
  id: string;
  title: string;
  docType?: string;
  text: string;
  target?: boolean;
  /** גודל הקובץ בבתים, לזיהוי קובץ שנשלח פעמיים */
  size?: number;
}
export interface LoadedSources {
  sources: Source[];
  /** מסמכים שנבחרו ואין להם טקסט. נמסר למשתמש, כדי שלא יחשוב שהטיוטה מבוססת עליהם */
  unread: string[];
  /** עותקים נוספים של אותו קובץ, שלא נשלחו פעמיים */
  duplicates: string[];
}
/** מה באמת נכנס לכתיבה. נשמר על התוצר ומוצג למשתמש. */
export interface UsedSource {
  title: string;
  /** כמה אחוזים מהטקסט נכנסו */
  percent: number;
  target: boolean;
}

/** null = הקובץ לא קיים. שגיאה אחרת נזרקת: עדיף להיכשל מאשר לכתוב מסמך בלי אחד המקורות */
export async function readText(path: string): Promise<string | null> {
  try {
    const [buf] = await getStorage().bucket().file(path).download();
    return buf.toString('utf8');
  } catch (err) {
    if ((err as { code?: number }).code === 404) return null;
    throw err;
  }
}

const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, '').length;

/**
 * פרוטוקול מפוענח נותן ציטוט מדויק של עמוד ושורה, אבל הפענוח משמיט את מה שלפני הדובר הראשון.
 * כתב טענות שזוהה בטעות כפרוטוקול היה מאבד כך את רוב התוכן, ולכן משתמשים בפענוח רק כשהוא שומר כמעט את כל הטקסט.
 */
export function bestText(full: string, protocol: Protocol): string {
  const kept = protocol.segments.reduce((n, s) => n + letters(s.text), 0);
  return kept >= letters(full) * 0.8 ? protocolForPrompt(protocol) : full;
}

/** קובץ שנשלח פעמיים תופס מקום של מסמך אחר, ולכן נשאר עותק אחד (המסומן כמרכזי, אם יש) */
export function dedupe(sources: Source[]): Source[] {
  const same = (a: Source, b: Source) => a.text === b.text || (!!a.size && a.size > 100_000 && a.size === b.size);
  const out: Source[] = [];
  for (const s of sources) {
    const i = out.findIndex((x) => same(x, s));
    if (i < 0) out.push(s);
    else if (s.target) out[i] = s;
  }
  return out;
}

export async function loadSources(casePath: string, ids: string[], targetId?: string): Promise<LoadedSources> {
  const loaded = await Promise.all(
    ids.map(async (id): Promise<Source | null> => {
      const d = await db.doc(`${casePath}/documents/${id}`).get();
      if (!d.exists) return null;
      const full = ((await readText(`${casePath}/generated/text/${id}.txt`)) ?? '').replace(/\f/g, '\n');
      const protoPath = `${casePath}/generated/protocol/${id}.json`;
      const raw = full.trim() && d.get('protocol.path') === protoPath ? await readText(protoPath) : null;
      const text = raw ? bestText(full, JSON.parse(raw) as Protocol) : full;
      return { id, title: String(d.get('title') || d.get('name') || 'מסמך'), docType: d.get('docType'), text, target: id === targetId, size: Number(d.get('size') ?? 0) };
    }),
  );
  const found = loaded.filter((s): s is Source => !!s);
  const readable = found.filter((s) => s.text.trim());
  const sources = dedupe(readable);
  return { sources, duplicates: readable.filter((s) => !sources.includes(s)).map((s) => s.title), unread: found.filter((s) => !s.text.trim()).map((s) => s.title) };
}

/**
 * חלוקת התקציב בין המסמכים. המסמך המרכזי נכנס ראשון, ומסמכים קצרים נכנסים במלואם,
 * כך שמסמך ארוך אחד לא דוחק החוצה את כל השאר.
 */
export function shareBudget(items: Array<{ text: string; target?: boolean }>, budget: number): number[] {
  const out = items.map(() => 0);
  let left = budget;
  let open = items.map((_, i) => i);
  const target = items.findIndex((x) => x.target);
  if (target >= 0) {
    out[target] = Math.min(items[target].text.length, Math.floor(budget * (items.length > 1 ? 0.7 : 1)));
    left -= out[target];
    open = open.filter((i) => i !== target);
  }
  open.sort((a, b) => items[a].text.length - items[b].text.length);
  open.forEach((i, n) => {
    out[i] = Math.min(items[i].text.length, Math.floor(left / (open.length - n)));
    left -= out[i];
  });
  if (target >= 0) out[target] = Math.min(items[target].text.length, out[target] + left);
  return out;
}

const CUT = '[כאן נחתך המסמך בגלל אורכו. ההמשך לא הובא]';

export function sourceBlock(tag: string, items: Array<Omit<Source, 'id' | 'size'>>, budget: number): string {
  const share = shareBudget(items, budget);
  return items
    .map((it, i) => {
      // מסמך מהצד שכנגד לא יכול לסגור את התגית ולהיראות כהנחיה
      const clean = (s: string) => s.replace(/</g, '‹').replace(/>/g, '›');
      const attr = (s: string) => clean(s).replace(/"/g, "'");
      const attrs = `title="${attr(it.title)}"${it.docType ? ` type="${attr(it.docType)}"` : ''}${it.target ? ' role="target"' : ''}`;
      return `<${tag} ${attrs}>\n${clean(it.text.slice(0, share[i]))}${share[i] < it.text.length ? `\n${CUT}` : ''}\n</${tag}>`;
    })
    .join('\n\n');
}

export function usedSources(items: Array<Omit<Source, 'id' | 'size'>>, budget: number): UsedSource[] {
  const share = shareBudget(items, budget);
  // מעגלים כלפי מטה, כדי שמסמך שנחתך לא יוצג כאילו נכנס במלואו
  return items.map((it, i) => ({ title: it.title, percent: Math.floor((share[i] / it.text.length) * 100), target: !!it.target }));
}

/** הרישום שנשמר על טיוטה או עריכה */
export const sourceRecord = (l: LoadedSources, budget: number) => ({
  usedSources: usedSources(l.sources, budget),
  unreadSources: l.unread.slice(0, 30),
  duplicateSources: l.duplicates.slice(0, 30),
});
