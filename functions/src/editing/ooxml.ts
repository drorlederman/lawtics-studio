import { DOMParser, XMLSerializer, type Document as XDoc, type Element as XEl, type Node as XNode } from '@xmldom/xmldom';
import JSZip from 'jszip';

/**
 * מנוע עריכה ל-DOCX קיים: מחיל רשימת שינויים מדויקת (טקסט ישן -> טקסט חדש בפסקה מסוימת)
 * כסימוני Word של הוספה ומחיקה (w:ins / w:del) או כשינוי ישיר, ומוסיף הערות בשוליים.
 * העיצוב הקיים נשמר: הטקסט החדש מקבל את עיצוב הריצה שהוא מחליף.
 */

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments';
const COMMENTS_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml';

export interface Edit {
  paragraph: number;
  find: string;
  replace: string;
}
export interface Comment {
  paragraph: number;
  anchor: string;
  text: string;
}
export interface ApplyOptions {
  mode: 'track' | 'direct';
  author: string;
  date?: Date;
}
export interface ApplyResult {
  buffer: Buffer;
  applied: number;
  failed: Array<{ paragraph: number; find: string; reason: string }>;
  comments: number;
}

const els = (parent: XEl | XDoc, name: string) => Array.from(parent.getElementsByTagNameNS(W, name)) as XEl[];
const kids = (el: XEl) => Array.from(el.childNodes).filter((n): n is XEl => n.nodeType === 1) as XEl[];
const local = (el: XEl) => el.localName;

/** ריצה שאפשר לפצל: rPr אופציונלי ו-w:t אחד בלבד */
function runText(r: XEl): { text: string; splittable: boolean } {
  let text = '';
  let tCount = 0;
  let other = false;
  for (const k of kids(r)) {
    const n = local(k);
    // סימון שבירת עמוד ש-Word שומר בזמן הצגה: לא תוכן, לא מונע פיצול
    if (n === 'rPr' || n === 'lastRenderedPageBreak') continue;
    if (n === 't') {
      tCount++;
      text += k.textContent ?? '';
    } else if (n === 'tab') {
      text += '\t';
      other = true;
    } else if (n === 'br' || n === 'cr') {
      text += '\n';
      other = true;
    } else {
      other = true;
    }
  }
  return { text, splittable: tCount === 1 && !other };
}

/** הריצות הגלויות של פסקה (בלי טקסט שכבר נמחק במעקב שינויים), לפי הסדר */
function paragraphRuns(p: XEl): XEl[] {
  return els(p, 'r').filter((r) => {
    for (let n = r.parentNode as XEl | null; n && n !== p; n = n.parentNode as XEl | null) {
      if (n.localName === 'del' || n.localName === 'moveFrom') return false;
    }
    // ריצות של פסקה מקוננת (למשל תיבת טקסט) לא שייכות לפסקה הזו
    for (let n = r.parentNode as XEl | null; n && n !== p; n = n.parentNode as XEl | null) {
      if (n.localName === 'p') return false;
    }
    return true;
  });
}

export function paragraphText(p: XEl): string {
  return paragraphRuns(p)
    .map((r) => runText(r).text)
    .join('');
}

/** פסקאות גוף המסמך לפי סדר הופעה (כולל טבלאות) */
export function bodyParagraphs(doc: XDoc): XEl[] {
  const body = els(doc, 'body')[0];
  if (!body) return [];
  // פסקאות בתיבות טקסט ובעותק החלופי (mc:Fallback) לא נספרות, כדי שהמספור יהיה יציב ושינוי לא יחול רק על עותק אחד
  return els(body, 'p').filter((p) => {
    for (let n = p.parentNode as XEl | null; n && n !== body; n = n.parentNode as XEl | null) {
      if (n.localName === 'txbxContent' || n.localName === 'Fallback') return false;
    }
    return true;
  });
}

export async function readParagraphs(buf: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(buf);
  const xml = await readPart(zip, 'word/document.xml');
  if (!xml) throw new Error('not a docx');
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  return bodyParagraphs(doc).map(paragraphText);
}

/** חלק XML בקובץ, עם תקרה לגודל אחרי פריסה (הגנה מפצצת zip) */
const MAX_PART_BYTES = 60 * 1024 * 1024;
async function readPart(zip: JSZip, name: string): Promise<string | undefined> {
  const f = zip.file(name);
  if (!f) return undefined;
  const size = (f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
  if (typeof size === 'number' && size > MAX_PART_BYTES) throw new Error('source-too-large');
  const text = await f.async('string');
  if (text.length > MAX_PART_BYTES) throw new Error('source-too-large');
  return text;
}

function tEl(r: XEl): XEl {
  return kids(r).find((k) => local(k) === 't')!;
}

function setText(doc: XDoc, r: XEl, text: string) {
  const t = tEl(r);
  while (t.firstChild) t.removeChild(t.firstChild);
  t.appendChild(doc.createTextNode(text));
  t.setAttribute('xml:space', 'preserve');
}

/** מונה מזהים לסימוני מעקב שינויים, שמתחיל אחרי כל מזהה שכבר קיים בקובץ */
interface Ids {
  next: number;
}

/** מפצל ריצה בנקודה k; מחזיר את הריצה השנייה */
function splitRun(doc: XDoc, r: XEl, k: number, ids: Ids): XEl {
  const text = runText(r).text;
  const second = r.cloneNode(true) as XEl;
  // לעותק מזהה חדש לשינוי עיצוב במעקב, ובלי סימון שבירת עמוד כפול
  for (const ch of els(second, 'rPrChange')) ch.setAttribute('w:id', String(ids.next++));
  for (const b of els(second, 'lastRenderedPageBreak')) b.parentNode!.removeChild(b);
  setText(doc, r, text.slice(0, k));
  setText(doc, second, text.slice(k));
  r.parentNode!.insertBefore(second, r.nextSibling);
  return second;
}

/**
 * מוצא את הטווח [s,e) בטקסט הפסקה, מפצל ריצות כך שהגבולות יפלו בין ריצות,
 * ומחזיר את הריצות שבטווח. null אם הטווח חוצה תוכן שאי אפשר לפצל.
 */
function isolate(doc: XDoc, p: XEl, s: number, e: number, ids: Ids): { runs: XEl[]; before: XEl | null } | null {
  const boundary = (pos: number): boolean => {
    let off = 0;
    for (const r of paragraphRuns(p)) {
      const { text, splittable } = runText(r);
      if (pos > off && pos < off + text.length) {
        if (!splittable) return false;
        splitRun(doc, r, pos - off, ids);
        return true;
      }
      off += text.length;
    }
    return true;
  };
  if (!boundary(s) || !boundary(e)) return null;
  const runs: XEl[] = [];
  let before: XEl | null = null;
  let off = 0;
  for (const r of paragraphRuns(p)) {
    const len = runText(r).text.length;
    if (off + len <= s && len > 0) before = r;
    if (off >= s && off + len <= e && len > 0) runs.push(r);
    off += len;
  }
  if (runs.some((r) => !runText(r).splittable)) return null;
  if (runs.length && runs.some((r) => r.parentNode !== runs[0].parentNode)) return null;
  return { runs, before };
}

function newRun(doc: XDoc, model: XEl | null, text: string, deleted = false): XEl {
  const r = doc.createElementNS(W, 'w:r');
  const src = model ? kids(model).find((k) => local(k) === 'rPr') : undefined;
  const rPr = (src ? src.cloneNode(true) : doc.createElementNS(W, 'w:rPr')) as XEl;
  // שינוי עיצוב במעקב שייך לריצה המקורית בלבד
  for (const ch of els(rPr, 'rPrChange')) rPr.removeChild(ch);
  if (/[\u0590-\u05FF]/.test(text)) ensureRtl(doc, rPr);
  if (rPr.childNodes.length) r.appendChild(rPr);
  const t = doc.createElementNS(W, deleted ? 'w:delText' : 'w:t');
  t.setAttribute('xml:space', 'preserve');
  t.appendChild(doc.createTextNode(text));
  r.appendChild(t);
  return r;
}

/** rtl במקום הנכון בסדר של CT_RPr (לפני cs, em, lang ...) */
const AFTER_RTL = new Set(['cs', 'em', 'lang', 'eastAsianLayout', 'specVanish', 'oMath']);
function ensureRtl(doc: XDoc, rPr: XEl) {
  if (kids(rPr).some((k) => local(k) === 'rtl')) return;
  const rtl = doc.createElementNS(W, 'w:rtl');
  rPr.insertBefore(rtl, kids(rPr).find((k) => AFTER_RTL.has(local(k) ?? '')) ?? null);
}

/** מקום להכנסת w:ins שאינו בתוך w:ins אחר: מפצל את ההכנסה הקיימת אם צריך */
function outsideIns(doc: XDoc, parent: XEl, ref: XNode | null, ids: Ids): { parent: XEl; ref: XNode | null } {
  if (parent.localName !== 'ins') return { parent, ref };
  const outer = parent.parentNode as XEl;
  if (!ref) return { parent: outer, ref: parent.nextSibling };
  if (ref === parent.firstChild) return { parent: outer, ref: parent };
  const tail = parent.cloneNode(false) as XEl;
  tail.setAttribute('w:id', String(ids.next++));
  for (let n: XNode | null = ref; n; ) {
    const nx: XNode | null = n.nextSibling;
    tail.appendChild(n);
    n = nx;
  }
  outer.insertBefore(tail, parent.nextSibling);
  return { parent: outer, ref: tail };
}

/** תווים שאסורים ב-XML (למשל תווי בקרה) יוצרים קובץ פגום */
// eslint-disable-next-line no-control-regex
export const xmlSafe = (s: string) => s.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD]/g, '');

/** מצמצם את השינוי לחלק שבאמת השתנה (תחילית וסיומת משותפות נשארות כמו שהן) */
export function trimCommon(find: string, replace: string): { pre: number; del: string; ins: string } {
  let pre = 0;
  while (pre < find.length && pre < replace.length && find[pre] === replace[pre]) pre++;
  let suf = 0;
  while (suf < find.length - pre && suf < replace.length - pre && find[find.length - 1 - suf] === replace[replace.length - 1 - suf]) suf++;
  return { pre, del: find.slice(pre, find.length - suf), ins: replace.slice(pre, replace.length - suf) };
}

async function ensureComments(zip: JSZip): Promise<{ doc: XDoc; root: XEl; nextId: number }> {
  const xml =
    (await zip.file('word/comments.xml')?.async('string')) ??
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${W}"/>`;
  // הקשר והגדרת סוג התוכן נבדקים כל אחד לחוד: קובץ יכול להכיל אחד מהם בלי השני
  const relsPath = 'word/_rels/document.xml.rels';
  const relsXml = await zip.file(relsPath)?.async('string');
  if (!relsXml) throw new Error('not a docx');
  const rels = new DOMParser().parseFromString(relsXml, 'text/xml');
  const relRoot = rels.documentElement!;
  const relList = Array.from(relRoot.getElementsByTagName('Relationship'));
  if (!relList.some((r) => r.getAttribute('Type') === COMMENTS_REL)) {
    const used = new Set(relList.map((r) => r.getAttribute('Id')));
    let n = relList.length + 1;
    while (used.has(`rId${n}`)) n++;
    const rel = rels.createElementNS(relRoot.namespaceURI, 'Relationship');
    rel.setAttribute('Id', `rId${n}`);
    rel.setAttribute('Type', COMMENTS_REL);
    rel.setAttribute('Target', 'comments.xml');
    relRoot.appendChild(rel);
    zip.file(relsPath, new XMLSerializer().serializeToString(rels));
  }
  const ctDoc = new DOMParser().parseFromString(await zip.file('[Content_Types].xml')!.async('string'), 'text/xml');
  const ctRoot = ctDoc.documentElement!;
  if (!Array.from(ctRoot.getElementsByTagName('Override')).some((o) => o.getAttribute('PartName') === '/word/comments.xml')) {
    const ov = ctDoc.createElementNS(ctRoot.namespaceURI, 'Override');
    ov.setAttribute('PartName', '/word/comments.xml');
    ov.setAttribute('ContentType', COMMENTS_CT);
    ctRoot.appendChild(ov);
    zip.file('[Content_Types].xml', new XMLSerializer().serializeToString(ctDoc));
  }
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const root = doc.documentElement as unknown as XEl;
  const ids = els(doc, 'comment').map((c) => Number(c.getAttributeNS(W, 'id') ?? c.getAttribute('w:id')) || 0);
  return { doc, root, nextId: ids.length ? Math.max(...ids) + 1 : 0 };
}

export async function applyEdits(buf: Buffer, edits: Edit[], comments: Comment[], opts: ApplyOptions): Promise<ApplyResult> {
  const zip = await JSZip.loadAsync(buf);
  const xml = await readPart(zip, 'word/document.xml');
  if (!xml) throw new Error('not a docx');
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const paras = bodyParagraphs(doc);
  const date = (opts.date ?? new Date()).toISOString().replace(/\.\d+Z$/, 'Z');
  const author = xmlSafe(opts.author).trim() || 'Lawtics';
  // מזהי מעקב שינויים צריכים להיות ייחודיים בכל חלקי המסמך, כולל עריכות קודמות
  const ids: Ids = { next: 1 };
  for (const name of Object.keys(zip.files).filter((n) => /^word\/[^/]+\.xml$/.test(n))) {
    const part = name === 'word/document.xml' ? xml : await readPart(zip, name);
    for (const m of (part ?? '').matchAll(/w:id="(\d+)"/g)) ids.next = Math.max(ids.next, Number(m[1]) + 1);
  }
  const mark = (el: XEl) => {
    el.setAttribute('w:id', String(ids.next++));
    el.setAttribute('w:author', author);
    el.setAttribute('w:date', date);
    return el;
  };
  const failed: ApplyResult['failed'] = [];
  let applied = 0;

  for (const ed of edits) {
    const p = paras[ed.paragraph];
    const fail = (reason: string) => failed.push({ paragraph: ed.paragraph, find: ed.find, reason });
    if (!p) {
      fail('paragraph-not-found');
      continue;
    }
    const text = paragraphText(p);
    const at = text.indexOf(ed.find);
    if (!ed.find || at < 0) {
      fail('text-not-found');
      continue;
    }
    const { pre, del, ins } = trimCommon(ed.find, ed.replace);
    if (!del && !ins) continue;
    const s = at + pre;
    const span = isolate(doc, p, s, s + del.length, ids);
    if (!span) {
      fail('complex-formatting');
      continue;
    }
    const model = span.runs[0] ?? span.before ?? paragraphRuns(p)[0] ?? null;
    // נקודת ההכנסה: במקום הריצות שנמחקות, או אחרי הריצה שלפני הטווח
    const parent = (span.runs[0]?.parentNode ?? span.before?.parentNode ?? p) as XEl;
    const anchor: XNode | null = span.runs[0] ?? (span.before ? span.before.nextSibling : firstContentChild(p));
    if (opts.mode === 'track') {
      let at: { parent: XEl; ref: XNode | null } = { parent, ref: anchor };
      if (span.runs.length) {
        // מחיקה בתוך הכנסה קיימת היא הדרך שבה Word עצמו מתעד את זה
        const delEl = mark(doc.createElementNS(W, 'w:del'));
        parent.insertBefore(delEl, anchor);
        for (const r of span.runs) {
          for (const t of kids(r).filter((k) => local(k) === 't')) {
            const dt = doc.createElementNS(W, 'w:delText');
            dt.setAttribute('xml:space', 'preserve');
            dt.appendChild(doc.createTextNode(t.textContent ?? ''));
            r.replaceChild(dt, t);
          }
          delEl.appendChild(r);
        }
        at = { parent, ref: delEl.nextSibling };
      }
      if (ins) {
        const insEl = mark(doc.createElementNS(W, 'w:ins'));
        insEl.appendChild(newRun(doc, model, ins));
        // הכנסה לא יכולה להיות בתוך הכנסה אחרת
        const o = outsideIns(doc, at.parent, at.ref, ids);
        o.parent.insertBefore(insEl, o.ref);
      }
    } else {
      if (ins) parent.insertBefore(newRun(doc, model, ins), anchor);
      for (const r of span.runs) r.parentNode!.removeChild(r);
    }
    applied++;
  }

  let added = 0;
  if (comments.length) {
    const c = await ensureComments(zip);
    for (const cm of comments) {
      const p = paras[cm.paragraph];
      if (!p || !cm.text.trim()) continue;
      const text = paragraphText(p);
      let at = cm.anchor ? text.indexOf(cm.anchor) : -1;
      let len = cm.anchor.length;
      if (at < 0) {
        at = 0;
        len = text.length;
      }
      const span = isolate(doc, p, at, at + len, ids);
      const runs = span?.runs.length ? span.runs : paragraphRuns(p);
      if (!runs.length) continue;
      const id = String(c.nextId++);
      const start = doc.createElementNS(W, 'w:commentRangeStart');
      start.setAttribute('w:id', id);
      const end = doc.createElementNS(W, 'w:commentRangeEnd');
      end.setAttribute('w:id', id);
      const refRun = doc.createElementNS(W, 'w:r');
      const refPr = doc.createElementNS(W, 'w:rPr');
      refPr.appendChild(doc.createElementNS(W, 'w:rtl'));
      refRun.appendChild(refPr);
      const ref = doc.createElementNS(W, 'w:commentReference');
      ref.setAttribute('w:id', id);
      refRun.appendChild(ref);
      const first = runs[0];
      const last = runs[runs.length - 1];
      first.parentNode!.insertBefore(start, first);
      last.parentNode!.insertBefore(end, last.nextSibling);
      last.parentNode!.insertBefore(refRun, end.nextSibling);

      const com = c.doc.createElementNS(W, 'w:comment');
      com.setAttribute('w:id', id);
      com.setAttribute('w:author', author);
      com.setAttribute('w:date', date);
      com.setAttribute('w:initials', author.slice(0, 2));
      for (const line of xmlSafe(cm.text).split('\n')) {
        const cp = c.doc.createElementNS(W, 'w:p');
        const pPr = c.doc.createElementNS(W, 'w:pPr');
        pPr.appendChild(c.doc.createElementNS(W, 'w:bidi'));
        cp.appendChild(pPr);
        const cr = c.doc.createElementNS(W, 'w:r');
        const rPr = c.doc.createElementNS(W, 'w:rPr');
        rPr.appendChild(c.doc.createElementNS(W, 'w:rtl'));
        cr.appendChild(rPr);
        const t = c.doc.createElementNS(W, 'w:t');
        t.setAttribute('xml:space', 'preserve');
        t.appendChild(c.doc.createTextNode(line));
        cr.appendChild(t);
        cp.appendChild(cr);
        com.appendChild(cp);
      }
      c.root.appendChild(com);
      added++;
    }
    zip.file('word/comments.xml', new XMLSerializer().serializeToString(c.doc));
  }

  zip.file('word/document.xml', new XMLSerializer().serializeToString(doc));
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer: out, applied, failed, comments: added };
}

/** הצאצא הראשון של הפסקה שאינו pPr, כדי להכניס טקסט בתחילת פסקה */
function firstContentChild(p: XEl): XNode | null {
  for (const k of kids(p)) if (local(k) !== 'pPr') return k;
  return null;
}
