import fs from 'node:fs';
import path from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import bidiFactory from 'bidi-js';
import { PDFDocument, PDFFont, PDFPage, degrees, rgb } from 'pdf-lib';

/**
 * הפקת חוברת נספחים כ-PDF: שער, תוכן עניינים, דף מפריד לכל נספח ומספור עמודים רץ.
 * pdf-lib מצייר גליפים משמאל לימין, ולכן כל שורה עוברת סידור חזותי לפי אלגוריתם ה-bidi לפני הציור.
 */

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 56;
const INK = rgb(0.06, 0.09, 0.16);
const MUTED = rgb(0.4, 0.45, 0.52);

export type AnnexNumbering = 'decimal' | 'hebrew';

export type AnnexSource =
  | { kind: 'pdf'; bytes: Uint8Array; fallbackText?: string }
  | { kind: 'image'; bytes: Uint8Array; format: 'png' | 'jpeg' }
  | { kind: 'text'; text: string; note?: string };

export interface AnnexInput {
  title: string;
  source: AnnexSource;
}

export interface BookletMeta {
  title: string;
  caseName?: string;
  caseNumber?: string;
  date?: string;
  numbering: AnnexNumbering;
  startNumber: number;
}

export interface BuiltBooklet {
  bytes: Uint8Array;
  pageCount: number;
  items: Array<{ label: string; title: string; startPage: number; pageCount: number; fromText?: boolean }>;
}

export class AnnexError extends Error {
  constructor(
    public code: 'encrypted' | 'unreadable' | 'too-many-pages' | 'empty',
    public index: number,
  ) {
    super(`${code} (annex ${index + 1})`);
  }
}

export const MAX_BOOKLET_PAGES = 2000;

// ---------- מספור עברי ----------

const ONES = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
const TENS = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
const HUNDREDS = ['', 'ק', 'ר', 'ש', 'ת', 'תק', 'תר', 'תש', 'תת', 'תתק'];

/** 1 -> א, 15 -> טו, 16 -> טז, 120 -> קכ (עד 999) */
export function hebrewNumeral(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 999) return String(n);
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (rest === 15) return HUNDREDS[h] + 'טו';
  if (rest === 16) return HUNDREDS[h] + 'טז';
  return HUNDREDS[h] + TENS[Math.floor(rest / 10)] + ONES[rest % 10];
}

export function annexLabel(n: number, numbering: AnnexNumbering): string {
  return `נספח ${numbering === 'hebrew' ? hebrewNumeral(n) : n}`;
}

// ---------- טקסט דו-כיווני ----------

const bidi = bidiFactory();

/** סדר חזותי של שורה אחת בכיוון בסיס ימין לשמאל */
export function visualOrder(line: string): string {
  if (!line) return line;
  const levels = bidi.getEmbeddingLevels(line, 'rtl');
  const chars = [...line];
  // bidi-js עובד לפי אינדקס UTF-16; תווים מחוץ ל-BMP הוסרו לפני כן ב-clean()
  bidi.getMirroredCharactersMap(line, levels.levels).forEach((ch, i) => {
    chars[i] = ch;
  });
  for (const [start, end] of bidi.getReorderSegments(line, levels)) {
    const seg = chars.slice(start, end + 1).reverse();
    chars.splice(start, end - start + 1, ...seg);
  }
  return chars.join('');
}

// ---------- גופנים ----------

function fontDir(): string {
  const candidates = [path.resolve(__dirname, '../../assets/fonts'), path.resolve(__dirname, '../../../assets/fonts')];
  const found = candidates.find((d) => fs.existsSync(path.join(d, 'DavidLibre-Regular.ttf')));
  if (!found) throw new Error('booklet fonts missing');
  return found;
}

interface Fonts {
  regular: PDFFont;
  bold: PDFFont;
  chars: Set<number>;
}

async function loadFonts(doc: PDFDocument): Promise<Fonts> {
  doc.registerFontkit(fontkit);
  const dir = fontDir();
  const regular = await doc.embedFont(fs.readFileSync(path.join(dir, 'DavidLibre-Regular.ttf')), { subset: true });
  const bold = await doc.embedFont(fs.readFileSync(path.join(dir, 'DavidLibre-Bold.ttf')), { subset: true });
  for (const f of [regular, bold]) forceLtrLayout(f);
  return { regular, bold, chars: new Set(regular.getCharacterSet()) };
}

/**
 * fontkit מזהה כתב עברי והופך את סדר הגליפים בעצמו, אבל רק לפי הכתב הראשון בשורה.
 * אנחנו מעבירים שורה שכבר סודרה חזותית (visualOrder), ולכן מכריחים פריסה משמאל לימין.
 */
function forceLtrLayout(font: PDFFont) {
  const fk = (font as unknown as { embedder: { font: { layout: (...a: unknown[]) => unknown } } }).embedder.font;
  const orig = fk.layout.bind(fk);
  fk.layout = (text: unknown, features: unknown) => orig(text, features, undefined, undefined, 'ltr');
}

/** מסיר ניקוד וטעמים, תווי כיווניות ותווים שאין בגופן */
function clean(s: string, chars: Set<number>): string {
  let out = '';
  for (const ch of s.normalize('NFC').replace(/[\u0591-\u05C7]|[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, (m) =>
    m === '\u05BE' ? '-' : '',
  )) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\t') out += ' ';
    else if (chars.has(cp)) out += ch;
    else if (/\s/.test(ch)) out += ' ';
    else if (cp > 0xffff || /\p{C}/u.test(ch)) continue;
    else out += '?';
  }
  return out;
}

// ---------- ציור ----------

class Writer {
  constructor(
    private fonts: Fonts,
    public page: PDFPage,
  ) {}

  width(text: string, size: number, bold = false) {
    return (bold ? this.fonts.bold : this.fonts.regular).widthOfTextAtSize(clean(text, this.fonts.chars), size);
  }

  /** ציור שורה; x הוא הקצה הימני (align end), המרכז (center) או השמאלי (start) */
  draw(text: string, x: number, y: number, size: number, opts: { bold?: boolean; align?: 'right' | 'center' | 'left'; color?: ReturnType<typeof rgb> } = {}) {
    const font = opts.bold ? this.fonts.bold : this.fonts.regular;
    const t = clean(text, this.fonts.chars);
    const w = font.widthOfTextAtSize(t, size);
    const left = opts.align === 'center' ? x - w / 2 : opts.align === 'left' ? x : x - w;
    this.page.drawText(visualOrder(t), { x: left, y, size, font, color: opts.color ?? INK });
  }

  /** שבירת טקסט לשורות לפי רוחב (על הטקסט הלוגי, לפני סידור חזותי) */
  wrap(text: string, size: number, maxWidth: number, bold = false): string[] {
    const font = bold ? this.fonts.bold : this.fonts.regular;
    const lines: string[] = [];
    // שורות נשברות לפני הניקוי: בגופן אין תו LF, ו-clean היה הופך אותו לרווח
    for (const raw of text.replace(/\r\n?|\f/g, '\n').split('\n')) {
      const para = clean(raw, this.fonts.chars);
      const words = para.split(/ +/).filter(Boolean);
      if (!words.length) {
        lines.push('');
        continue;
      }
      let line = '';
      for (const w of words) {
        const next = line ? `${line} ${w}` : w;
        if (font.widthOfTextAtSize(next, size) <= maxWidth) {
          line = next;
          continue;
        }
        if (line) lines.push(line);
        // מילה ארוכה מהשורה כולה (קישור, רצף תווים): חותכים
        let rest = w;
        while (font.widthOfTextAtSize(rest, size) > maxWidth) {
          // חיפוש בינארי של נקודת החיתוך
          let lo = 1;
          let hi = rest.length - 1;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (font.widthOfTextAtSize(rest.slice(0, mid), size) <= maxWidth) lo = mid;
            else hi = mid - 1;
          }
          lines.push(rest.slice(0, lo));
          rest = rest.slice(lo);
        }
        line = rest;
      }
      lines.push(line);
    }
    return lines;
  }
}

function truncate(w: Writer, text: string, size: number, maxWidth: number, bold = false): string {
  if (w.width(text, size, bold) <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && w.width(`${t}…`, size, bold) > maxWidth) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

function drawCover(doc: PDFDocument, fonts: Fonts, meta: BookletMeta) {
  const w = new Writer(fonts, doc.addPage(A4));
  const cx = A4[0] / 2;
  let y = 560;
  w.page.drawRectangle({ x: cx - 40, y: y + 60, width: 80, height: 3, color: rgb(0.85, 0.47, 0.02) });
  w.draw('חוברת נספחים', cx, y, 30, { bold: true, align: 'center' });
  y -= 48;
  for (const line of w.wrap(meta.title, 20, A4[0] - 2 * MARGIN, true).slice(0, 4)) {
    w.draw(line, cx, y, 20, { bold: true, align: 'center' });
    y -= 30;
  }
  y -= 16;
  for (const extra of [meta.caseName, meta.caseNumber].filter((s): s is string => !!s)) {
    for (const line of w.wrap(extra, 14, A4[0] - 2 * MARGIN).slice(0, 3)) {
      w.draw(line, cx, y, 14, { align: 'center', color: MUTED });
      y -= 22;
    }
  }
  if (meta.date) w.draw(meta.date, cx, 120, 12, { align: 'center', color: MUTED });
}

const TOC_TOP = A4[1] - MARGIN - 40;
const TOC_ROW = 22;
const TOC_ROWS_FIRST = Math.floor((TOC_TOP - 40 - MARGIN - 20) / TOC_ROW);
const TOC_ROWS_NEXT = Math.floor((A4[1] - MARGIN - MARGIN - 20) / TOC_ROW);

export function tocPageCount(items: number): number {
  if (items <= TOC_ROWS_FIRST) return 1;
  return 1 + Math.ceil((items - TOC_ROWS_FIRST) / TOC_ROWS_NEXT);
}

function drawToc(doc: PDFDocument, fonts: Fonts, rows: BuiltBooklet['items'], at: number) {
  const pages = tocPageCount(rows.length);
  const right = A4[0] - MARGIN;
  const labelW = 70;
  const pageColX = MARGIN;
  const titleRight = right - labelW - 10;
  const titleMax = titleRight - (pageColX + 50);
  let r = 0;
  for (let p = 0; p < pages; p++) {
    const w = new Writer(fonts, doc.insertPage(at + p, A4));
    let y = A4[1] - MARGIN - 10;
    if (p === 0) {
      w.draw('תוכן עניינים', A4[0] / 2, y, 20, { bold: true, align: 'center' });
      y -= 40;
    }
    w.draw('נספח', right, y, 11, { bold: true, color: MUTED });
    w.draw('שם המסמך', titleRight, y, 11, { bold: true, color: MUTED });
    w.draw('עמוד', pageColX, y, 11, { bold: true, color: MUTED, align: 'left' });
    w.page.drawLine({ start: { x: MARGIN, y: y - 6 }, end: { x: right, y: y - 6 }, thickness: 0.6, color: MUTED });
    y -= TOC_ROW + 2;
    const max = p === 0 ? TOC_ROWS_FIRST : TOC_ROWS_NEXT;
    for (let i = 0; i < max && r < rows.length; i++, r++) {
      const row = rows[r];
      w.draw(row.label, right, y, 12, { bold: true });
      w.draw(truncate(w, row.title, 12, titleMax), titleRight, y, 12);
      w.draw(String(row.startPage), pageColX, y, 12, { align: 'left' });
      y -= TOC_ROW;
    }
  }
}

function drawDivider(doc: PDFDocument, fonts: Fonts, label: string, title: string) {
  const w = new Writer(fonts, doc.addPage(A4));
  const cx = A4[0] / 2;
  w.draw(label, cx, 470, 40, { bold: true, align: 'center' });
  let y = 420;
  for (const line of w.wrap(title, 18, A4[0] - 2 * MARGIN - 40).slice(0, 5)) {
    w.draw(line, cx, y, 18, { align: 'center' });
    y -= 28;
  }
}

function drawTextPages(doc: PDFDocument, fonts: Fonts, text: string, note: string | undefined, index: number): number {
  const size = 12;
  const lh = 18;
  const probe = new Writer(fonts, doc.addPage(A4));
  doc.removePage(doc.getPageCount() - 1);
  const lines = probe.wrap(text, size, A4[0] - 2 * MARGIN);
  let count = 0;
  let w: Writer | null = null;
  let y = 0;
  const newPage = () => {
    w = new Writer(fonts, doc.addPage(A4));
    count++;
    y = A4[1] - MARGIN;
    if (note && count === 1) {
      w.draw(note, A4[0] - MARGIN, y, 10, { color: MUTED });
      y -= lh * 1.5;
    }
  };
  newPage();
  for (const line of lines) {
    if (y < MARGIN + 20) {
      if (doc.getPageCount() >= MAX_BOOKLET_PAGES) throw new AnnexError('too-many-pages', index);
      newPage();
    }
    if (line) w!.draw(line, A4[0] - MARGIN, y, size);
    y -= lh;
  }
  return count;
}

function drawImagePage(doc: PDFDocument, img: Awaited<ReturnType<PDFDocument['embedPng']>>) {
  const page = doc.addPage(A4);
  const maxW = A4[0] - 2 * 36;
  const maxH = A4[1] - 2 * 36 - 20;
  const scale = Math.min(maxW / img.width, maxH / img.height, 1);
  const w = img.width * scale;
  const h = img.height * scale;
  page.drawImage(img, { x: (A4[0] - w) / 2, y: (A4[1] - h) / 2 + 10, width: w, height: h });
}

/** מספר עמוד במרכז התחתית החזותית של העמוד, גם בעמוד מסובב */
function stampPageNumber(page: PDFPage, font: PDFFont, n: number) {
  const text = String(n);
  const size = 10;
  const tw = font.widthOfTextAtSize(text, size);
  const box = page.getCropBox();
  const r = (((page.getRotation().angle % 360) + 360) % 360) as 0 | 90 | 180 | 270;
  const [W] = r === 90 || r === 270 ? [box.height, box.width] : [box.width, box.height];
  // נקודה בקואורדינטות חזותיות -> קואורדינטות העמוד
  const toPage = (vx: number, vy: number) => {
    switch (r) {
      case 90:
        return { x: box.x + box.width - vy, y: box.y + vx };
      case 180:
        return { x: box.x + box.width - vx, y: box.y + box.height - vy };
      case 270:
        return { x: box.x + vy, y: box.y + box.height - vx };
      default:
        return { x: box.x + vx, y: box.y + vy };
    }
  };
  const vx = W / 2 - tw / 2;
  const vy = 18;
  const bg = toPage(vx - 4, vy - 3);
  page.drawRectangle({ x: bg.x, y: bg.y, width: tw + 8, height: size + 5, color: rgb(1, 1, 1), rotate: degrees(r) });
  const p = toPage(vx, vy);
  page.drawText(text, { x: p.x, y: p.y, size, font, color: INK, rotate: degrees(r) });
}

export async function buildBooklet(meta: BookletMeta, annexes: AnnexInput[]): Promise<BuiltBooklet> {
  const doc = await PDFDocument.create();
  doc.setTitle(meta.title);
  doc.setCreator('Lawtics Studio');
  doc.setProducer('Lawtics Studio');
  const fonts = await loadFonts(doc);

  drawCover(doc, fonts, meta);
  const tocPages = tocPageCount(annexes.length);
  const items: BuiltBooklet['items'] = [];

  for (let i = 0; i < annexes.length; i++) {
    const a = annexes[i];
    const label = annexLabel(meta.startNumber + i, meta.numbering);
    // מספר העמוד כולל את עמודי תוכן העניינים שיתווספו אחרי השער
    const startPage = doc.getPageCount() + tocPages + 1;
    drawDivider(doc, fonts, label, a.title);
    const before = doc.getPageCount();
    const src = a.source;
    let fromText = src.kind === 'text' && !!src.note;
    if (src.kind === 'pdf') {
      let input: PDFDocument | null = null;
      try {
        input = await PDFDocument.load(src.bytes, { updateMetadata: false });
      } catch (err) {
        const code = /encrypt/i.test(String(err)) ? 'encrypted' : 'unreadable';
        // PDF מוצפן (גם הגנת "בעלים" בלבד): אי אפשר להעתיק עמודים, ולכן מצרפים את הטקסט שחולץ ממנו
        if (!src.fallbackText?.trim()) throw new AnnexError(code, i);
        drawTextPages(doc, fonts, src.fallbackText, 'לא ניתן היה להעתיק את עמודי הקובץ המקורי (למשל קובץ מוגן), ולכן צורף הטקסט שחולץ ממנו', i);
        fromText = true;
      }
      if (input) {
        if (input.getPageCount() === 0) throw new AnnexError('empty', i);
        if (before + input.getPageCount() + tocPages > MAX_BOOKLET_PAGES) throw new AnnexError('too-many-pages', i);
        const copied = await doc.copyPages(input, input.getPageIndices());
        for (const p of copied) doc.addPage(p);
      }
    } else if (src.kind === 'image') {
      try {
        drawImagePage(doc, src.format === 'png' ? await doc.embedPng(src.bytes) : await doc.embedJpg(src.bytes));
      } catch {
        throw new AnnexError('unreadable', i);
      }
    } else {
      if (!src.text.trim()) throw new AnnexError('empty', i);
      drawTextPages(doc, fonts, src.text, src.note, i);
    }
    if (doc.getPageCount() + tocPages > MAX_BOOKLET_PAGES) throw new AnnexError('too-many-pages', i);
    items.push({ label, title: a.title, startPage, pageCount: doc.getPageCount() - before + 1, ...(fromText ? { fromText } : {}) });
  }

  drawToc(doc, fonts, items, 1);
  const pages = doc.getPages();
  pages.forEach((p, idx) => {
    if (idx > 0) stampPageNumber(p, fonts.regular, idx + 1);
  });
  const bytes = await doc.save({ useObjectStreams: true });
  return { bytes, pageCount: pages.length, items };
}
