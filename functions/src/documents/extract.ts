import { DocumentProcessorServiceClient } from '@google-cloud/documentai';
import mammoth from 'mammoth';
import { PDFDocument } from 'pdf-lib';
import { DOCAI_LOCATION } from '../config';

/** Document AI מעבד עד 15 עמודים בבקשה סינכרונית; קבצים ארוכים מפוצלים */
const PAGES_PER_CHUNK = 15;
/** תקרת עמודים לסריקה אחת (עלות OCR); מסמך ארוך יותר מפצלים לפני העלאה */
export const MAX_OCR_PAGES = 1500;

const OCR_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/tiff', 'image/webp']);

export interface Extracted {
  text: string;
  pageCount?: number;
  method: 'ocr' | 'docx' | 'text' | 'rtf' | 'none';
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

async function ocr(projectId: string, content: Buffer, mimeType: string): Promise<string> {
  const name = await ocrProcessor(projectId);
  const [res] = await docai().processDocument({
    name,
    rawDocument: { content: content.toString('base64'), mimeType },
    // עברית; Document AI מחזיר טקסט בסדר קריאה לוגי (מימין לשמאל), בלי היפוך אותיות
    processOptions: { ocrConfig: { hints: { languageHints: ['he', 'en'] } } },
  });
  return res.document?.text ?? '';
}

async function ocrPdf(projectId: string, content: Buffer): Promise<{ text: string; pageCount: number }> {
  const src = await PDFDocument.load(content, { ignoreEncryption: true });
  const pageCount = src.getPageCount();
  if (pageCount > MAX_OCR_PAGES) throw new Error('too-many-pages');
  if (pageCount <= PAGES_PER_CHUNK) return { text: await ocr(projectId, content, 'application/pdf'), pageCount };

  const parts: string[] = [];
  for (let start = 0; start < pageCount; start += PAGES_PER_CHUNK) {
    const chunk = await PDFDocument.create();
    const idx = Array.from({ length: Math.min(PAGES_PER_CHUNK, pageCount - start) }, (_, i) => start + i);
    const pages = await chunk.copyPages(src, idx);
    pages.forEach((p) => chunk.addPage(p));
    const bytes = Buffer.from(await chunk.save());
    parts.push(await ocr(projectId, bytes, 'application/pdf'));
  }
  return { text: parts.join('\n'), pageCount };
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

export async function extractText(projectId: string, content: Buffer, contentType: string): Promise<Extracted> {
  if (contentType === 'application/pdf') {
    const { text, pageCount } = await ocrPdf(projectId, content);
    return { text, pageCount, method: 'ocr' };
  }
  if (OCR_TYPES.has(contentType)) return { text: await ocr(projectId, content, contentType), pageCount: 1, method: 'ocr' };
  if (contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const { value } = await mammoth.extractRawText({ buffer: content });
    return { text: value, method: 'docx' };
  }
  if (contentType === 'text/plain') return { text: content.toString('utf8'), method: 'text' };
  if (contentType === 'application/rtf') return { text: rtfToText(content.toString('latin1')), method: 'rtf' };
  // ‎.doc ישן ו-HEIC: עדיין אין המרה בשרת
  return { text: '', method: 'none', note: 'unsupported-format' };
}
