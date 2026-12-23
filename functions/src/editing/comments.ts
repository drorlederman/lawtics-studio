import type { Document as XDoc, Element as XEl } from '@xmldom/xmldom';

/** קריאת הערות השוליים שכבר נמצאות בקובץ, כדי שהמשתמש יוכל לבקש תיקונים בהערות ב-Word */
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15 = 'http://schemas.microsoft.com/office/word/2012/wordml';

/** ראשי התיבות של הערות שהמערכת כתבה. כך מבדילים בינן לבין הערות של המשתמש, גם כששם המחבר זהה */
export const SYSTEM_INITIALS = 'AI';

export interface ExistingComment {
  id: string;
  author: string;
  text: string;
  /** הפסקה שההערה מוצמדת אליה */
  paragraph: number;
  /** הטקסט המסומן; ריק כשההערה מוצמדת לנקודה */
  anchor: string;
  /** הערה שהמערכת כתבה בסבב קודם */
  system: boolean;
  /** מזהה ההערה שזו תשובה לה */
  replyTo?: string;
}

const els = (n: XDoc | XEl, name: string) => Array.from(n.getElementsByTagNameNS(W, name)) as XEl[];

const isOn = (v: string | null) => v === '1' || v === 'true' || v === 'on';

/** paraId של הפסקה האחרונה בהערה: לפיו Word מקשר בין הערה, תשובות וסימון "טופל" */
function paraIdOf(c: XEl): string {
  const ps = els(c, 'p');
  return ps[ps.length - 1]?.getAttributeNS(W14, 'paraId') ?? '';
}

function commentText(c: XEl): string {
  return els(c, 'p')
    .map((p) => els(p, 't').map((t) => t.textContent ?? '').join(''))
    .join('\n')
    .trim();
}

const extended = (ext: XDoc | null) => (ext ? (Array.from(ext.getElementsByTagNameNS(W15, 'commentEx')) as XEl[]) : []);

export function readComments(
  paras: XEl[],
  comments: XDoc | null,
  ext: XDoc | null,
  runText: (r: XEl) => string,
): ExistingComment[] {
  if (!comments) return [];
  const byParaId = new Map(extended(ext).map((e) => [e.getAttributeNS(W15, 'paraId') ?? '', e]));
  const list = els(comments, 'comment');
  const idByParaId = new Map(list.map((c) => [paraIdOf(c), c.getAttributeNS(W, 'id') ?? '']));

  // מעבר אחד על המסמך לפי הסדר: טווח פתוח אוסף את הטקסט שבתוכו, גם על פני כמה פסקאות
  const place = new Map<string, { paragraph: number; anchor: string }>();
  const open = new Set<string>();
  paras.forEach((p, n) => {
    for (const el of Array.from(p.getElementsByTagNameNS(W, '*')) as XEl[]) {
      const id = el.getAttributeNS(W, 'id') ?? '';
      if (el.localName === 'commentRangeStart') {
        open.add(id);
        if (!place.has(id)) place.set(id, { paragraph: n, anchor: '' });
      } else if (el.localName === 'commentRangeEnd') open.delete(id);
      else if (el.localName === 'commentReference') {
        if (!place.has(id)) place.set(id, { paragraph: n, anchor: '' });
      } else if (el.localName === 'r' && open.size) {
        const t = runText(el);
        for (const o of open) place.get(o)!.anchor += t;
      }
    }
  });

  const out: ExistingComment[] = [];
  for (const c of list) {
    const id = c.getAttributeNS(W, 'id') ?? '';
    const ex = byParaId.get(paraIdOf(c));
    const parentPara = ex?.getAttributeNS(W15, 'paraIdParent') ?? '';
    const parent = parentPara ? byParaId.get(parentPara) : undefined;
    // שרשור שסומן "טופל" כבר לא מבקש כלום
    if (isOn(ex?.getAttributeNS(W15, 'done') ?? null) || isOn(parent?.getAttributeNS(W15, 'done') ?? null)) continue;
    const replyTo = parentPara ? idByParaId.get(parentPara) : undefined;
    const at = place.get(id) ?? (replyTo !== undefined ? place.get(replyTo) : undefined);
    const text = commentText(c);
    if (!at || !text) continue;
    out.push({
      id,
      author: c.getAttributeNS(W, 'author') ?? '',
      text,
      paragraph: at.paragraph,
      anchor: at.anchor.trim().slice(0, 500),
      system: c.getAttributeNS(W, 'initials') === SYSTEM_INITIALS,
      ...(replyTo !== undefined ? { replyTo } : {}),
    });
  }
  return out;
}

/** מסמן הערות כ"טופל" ב-Word. אפשרי רק בקובץ שיש בו commentsExtended.xml (כל גרסה עדכנית של Word) */
export function markCommentsDone(comments: XDoc, ext: XDoc, ids: string[]): number {
  const paraIds = new Map(els(comments, 'comment').map((c) => [c.getAttributeNS(W, 'id') ?? '', paraIdOf(c)]));
  const byParaId = new Map(extended(ext).map((e) => [e.getAttributeNS(W15, 'paraId') ?? '', e]));
  let n = 0;
  for (const id of new Set(ids)) {
    const pid = paraIds.get(id);
    let ex = pid ? byParaId.get(pid) : undefined;
    // "טופל" נרשם על תחילת השרשור
    const parent = ex?.getAttributeNS(W15, 'paraIdParent');
    if (parent) ex = byParaId.get(parent) ?? ex;
    if (!ex) continue;
    ex.setAttributeNS(W15, 'w15:done', '1');
    n++;
  }
  return n;
}
