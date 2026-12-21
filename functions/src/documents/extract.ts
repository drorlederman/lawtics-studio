import { DocumentProcessorServiceClient } from '@google-cloud/documentai';
import mammoth from 'mammoth';
import WordExtractor from 'word-extractor';
import heicConvert from 'heic-convert';
import { PDFDocument } from 'pdf-lib';
import { logger } from 'firebase-functions/v2';
import { trackOcrPages } from '../lib/usage';
import { DOCAI_LOCATION } from '../config';

/** Document AI מעבד עד 15 עמודים בבקשה סינכרונית; קבצים ארוכים מפוצלים */
const PAGES_PER_CHUNK = 15;
/** תקרת עמודים לסריקה אחת (עלות OCR); מסמך ארוך יותר מפצלים לפני העלאה */
export const MAX_OCR_PAGES = 1500;

const OCR_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/tiff', 'image/webp']);

export interface Extracted {
  text: string;
  pageCount?: number;
  method: 'ocr' | 'docx' | 'doc' | 'text' | 'rtf' | 'none';
  note?: string;
}

let client: DocumentProcessorServiceClient | null = null;
let processorName: string | null = null;

function docai() {
  if (!client) {
    const loc = DOCAI_LOCATION.value();
    client = new DocumentProcessorServiceClient({ apiEndpoint: `${loc}-documentai.googleapis.com` });
  }
  return client;
}

/** מאתר (או יוצר בפעם הראשונה) מעבד OCR באזור שנבחר */
async function ocrProcessor(projectId: string): Promise<string> {
  if (processorName) return processorName;
  const parent = `projects/${projectId}/locations/${DOCAI_LOCATION.value()}`;
  const [list] = await docai().listProcessors({ parent });
  const existing = list.find((p) => p.type === 'OCR_PROCESSOR' && p.state === 'ENABLED');
  if (existing?.name) {
    processorName = existing.name;
    return processorName;
  }
  const [created] = await docai().createProcessor({
    parent,
    processor: { type: 'OCR_PROCESSOR', displayName: 'lawtics-ocr' },
  });
  if (!created.name) throw new Error('Document AI processor was not created');
  processorName = created.name;
  return processorName;
}

type DocAiDocument = { text?: string | null; pages?: Array<{ layout?: { textAnchor?: { textSegments?: Array<{ startIndex?: unknown; endIndex?: unknown }> | null } | null } | null }> | null };

/** הטקסט של כל עמוד לפי העוגנים של Document AI, כדי לשמור גבולות עמודים (לציטוט מפרוטוקולים) */
export function pageTexts(doc: DocAiDocument | null | undefined): string[] {
  const text = doc?.text ?? '';
  const pages = doc?.pages ?? [];
  if (!pages.length) return [text];
  return pages.map((p) =>
    (p.layout?.textAnchor?.textSegments ?? []).map((seg) => text.slice(Number(seg.startIndex ?? 0), Number(seg.endIndex ?? 0))).join(''),
  );
}

/** תו מפריד בין עמודים בטקסט שנשמר */
export const PAGE_BREAK = '\f';

async function ocr(projectId: string, content: Buffer, mimeType: string): Promise<string[]> {
  const name = await ocrProcessor(projectId);
  const [res] = await docai().processDocument({
    name,
    rawDocument: { content: content.toString('base64'), mimeType },
    // עברית; Document AI מחזיר טקסט בסדר קריאה לוגי (מימין לשמאל), בלי היפוך אותיות
    processOptions: { ocrConfig: { hints: { languageHints: ['he', 'en'] } } },
  });
  await trackOcrPages(res.document?.pages?.length ?? 1);
  return pageTexts(res.document as DocAiDocument);
}

/** כמה חלקים נסרקים במקביל (Document AI מאפשר כמה בקשות סינכרוניות בו-זמנית) */
const OCR_CONCURRENCY = 5;
/** בקשה סינכרונית ל-Document AI מוגבלת בגודל; חלק גדול מזה מפוצל לחלקים קטנים יותר */
const MAX_CHUNK_BYTES = 18 * 1024 * 1024;
/** עוצרים לפני תקרת הזמן של הפונקציה (540 שניות) ושומרים את מה שנסרק, במקום להיקטע באמצע */
const OCR_BUDGET_MS = 420_000;

/** שגיאה עם קוד שמוצג למשתמש */
export class ExtractError extends Error {
  constructor(public code: string, cause?: unknown) {
    super(`${code}${cause ? `: ${String(cause)}` : ''}`);
  }
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const code = (err as { code?: number }).code;
    // 3 = INVALID_ARGUMENT: ניסיון חוזר לא יעזור
    if (code === 3) throw err;
    await new Promise((r) => setTimeout(r, 2000));
    return fn();
  }
}

async function chunkBytes(src: PDFDocument, idx: number[]): Promise<Buffer> {
  const chunk = await PDFDocument.create();
  const pages = await chunk.copyPages(src, idx);
  pages.forEach((p) => chunk.addPage(p));
  return Buffer.from(await chunk.save());
}

type RangeResult = { pages: Map<number, string>; failed: number[] };

/** סריקת טווח עמודים; אם החלק גדול מדי או נדחה, מפצלים אותו לחצי ומנסים שוב */
async function ocrRange(projectId: string, src: PDFDocument, idx: number[], deadline: number): Promise<RangeResult> {
  if (Date.now() > deadline) return { pages: new Map(), failed: idx };
  const bytes = await chunkBytes(src, idx);
  if (bytes.length > MAX_CHUNK_BYTES && idx.length > 1) return splitRange(projectId, src, idx, deadline);
  try {
    const texts = await withRetry(() => ocr(projectId, bytes, 'application/pdf'));
    // אם מספר העמודים שחזרו לא תואם, הכל משויך לעמוד הראשון בטווח (עדיף מאשר לשבש את המספור)
    const pages = new Map<number, string>();
    if (texts.length === idx.length) idx.forEach((p, i) => pages.set(p, texts[i]));
    else pages.set(idx[0], texts.join('\n'));
    return { pages, failed: [] };
  } catch (err) {
    if (idx.length > 1) return splitRange(projectId, src, idx, deadline);
    logger.warn('ocr page failed', { page: idx[0] + 1, bytes: bytes.length, err: String(err) });
    return { pages: new Map(), failed: idx };
  }
}

async function splitRange(projectId: string, src: PDFDocument, idx: number[], deadline: number): Promise<RangeResult> {
  const mid = Math.ceil(idx.length / 2);
  const a = await ocrRange(projectId, src, idx.slice(0, mid), deadline);
  const b = await ocrRange(projectId, src, idx.slice(mid), deadline);
  return { pages: new Map([...a.pages, ...b.pages]), failed: [...a.failed, ...b.failed] };
}

/** טקסט העמודים מחובר בתו \f; עמוד שלא נסרק נשאר ריק כדי שמספור העמודים יישמר */
export function joinPages(pageCount: number, pages: Map<number, string>): string {
  return Array.from({ length: pageCount }, (_, i) => (pages.get(i) ?? '').replace(/\f/g, '\n').trim()).join(PAGE_BREAK);
}

/** "3-5, 9" */
export function pageRanges(pages: number[]): string {
  const out: string[] = [];
  const sorted = [...pages].sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(i === j ? `${sorted[i] + 1}` : `${sorted[i] + 1}-${sorted[j] + 1}`);
    i = j + 1;
  }
  return out.join(', ');
}

async function ocrPdf(projectId: string, content: Buffer): Promise<{ text: string; pageCount: number; note?: string }> {
  let src: PDFDocument;
  try {
    src = await PDFDocument.load(content, { ignoreEncryption: true });
  } catch (err) {
    throw new ExtractError('pdf-unreadable', err);
  }
  const pageCount = src.getPageCount();
  if (pageCount > MAX_OCR_PAGES) throw new ExtractError('too-many-pages');
  if (pageCount <= PAGES_PER_CHUNK && content.length <= MAX_CHUNK_BYTES) {
    try {
      const texts = await withRetry(() => ocr(projectId, content, 'application/pdf'));
      const pages = new Map<number, string>();
      if (texts.length === pageCount) texts.forEach((t, i) => pages.set(i, t));
      else pages.set(0, texts.join('\n'));
      return { text: joinPages(pageCount, pages), pageCount };
    } catch (err) {
      logger.warn('whole-file ocr failed, splitting', { pageCount, err: String(err) });
    }
  }

  const deadline = Date.now() + OCR_BUDGET_MS;
  const ranges: number[][] = [];
  for (let start = 0; start < pageCount; start += PAGES_PER_CHUNK) {
    ranges.push(Array.from({ length: Math.min(PAGES_PER_CHUNK, pageCount - start) }, (_, i) => start + i));
  }
  const results: RangeResult[] = new Array(ranges.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(OCR_CONCURRENCY, ranges.length) }, async () => {
      while (next < ranges.length) {
        const i = next++;
        results[i] = await ocrRange(projectId, src, ranges[i], deadline);
      }
    }),
  );
  const failed = results.flatMap((r) => r.failed);
  const text = joinPages(pageCount, new Map(results.flatMap((r) => [...r.pages])));
  if (failed.length === pageCount) throw new ExtractError(Date.now() > deadline ? 'ocr-timeout' : 'ocr-failed');
  // חלק מהעמודים לא נסרקו: שומרים את מה שיש ומציינים אילו עמודים חסרים
  return { text, pageCount, note: failed.length ? `missing-pages:${pageRanges(failed)}` : undefined };
}

/** הסרה גסה של קודי RTF; מספיקה לסיווג. מסמכי RTF מלאים יומרו ל-DOCX בהמשך. */
export function rtfToText(rtf: string): string {
  return rtf
    .replace(/\\'([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, n: string) => String.fromCharCode((Number(n) + 65536) % 65536))
    .replace(/\\par[d]?/g, '\n')
    .replace(/\{\\\*[^{}]*\}/g, '')
    .replace(/\\[a-z]+-?\d* ?/gi, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const HEIC_TYPES = new Set(['image/heic', 'image/heif']);

/** ‎.doc ישן (Word 97-2003). קבצים רבים בשם .doc הם בפועל docx או rtf, ולכן בודקים לפי התוכן */
export async function docToText(content: Buffer): Promise<Extracted> {
  if (content.subarray(0, 2).toString('latin1') === 'PK') {
    const { value } = await mammoth.extractRawText({ buffer: content });
    return { text: value, method: 'docx' };
  }
  if (content.subarray(0, 5).toString('latin1') === '{\\rtf') {
    return { text: rtfToText(content.toString('latin1')), method: 'rtf' };
  }
  const doc = await new WordExtractor().extract(content);
  const parts = [doc.getHeaders({ includeFooters: false }), doc.getBody(), doc.getFootnotes(), doc.getEndnotes()];
  const text = parts
    .map((p) => p.trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\r\n?/g, '\n');
  return { text, method: 'doc' };
}

/** תמונת HEIC מאייפון: Document AI לא מקבל HEIC, ולכן ממירים ל-JPEG לפני הסריקה */
export async function heicToJpeg(content: Buffer): Promise<Buffer> {
  const out = await heicConvert({ buffer: new Uint8Array(content), format: 'JPEG', quality: 0.9 });
  return Buffer.from(out);
}

export async function extractText(projectId: string, content: Buffer, contentType: string): Promise<Extracted> {
  if (contentType === 'application/pdf') {
    const { text, pageCount, note } = await ocrPdf(projectId, content);
    return { text, pageCount, method: 'ocr', ...(note ? { note } : {}) };
  }
  if (OCR_TYPES.has(contentType)) return { text: (await ocr(projectId, content, contentType)).join('\n'), pageCount: 1, method: 'ocr' };
  if (HEIC_TYPES.has(contentType)) {
    return { text: (await ocr(projectId, await heicToJpeg(content), 'image/jpeg')).join('\n'), pageCount: 1, method: 'ocr' };
  }
  if (contentType === 'application/msword') return docToText(content);
  if (contentType === DOCX) {
    const { value } = await mammoth.extractRawText({ buffer: content });
    return { text: value, method: 'docx' };
  }
  if (contentType === 'text/plain') return { text: content.toString('utf8'), method: 'text' };
  if (contentType === 'application/rtf') return { text: rtfToText(content.toString('latin1')), method: 'rtf' };
  return { text: '', method: 'none', note: 'unsupported-format' };
}
