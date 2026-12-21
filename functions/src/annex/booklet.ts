import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase } from '../lib/roles';
import { requireQuota } from '../lib/quota';
import { imageSize } from '../drafting/image';
import { auditInBatch } from '../lib/audit';
import { heicToJpeg } from '../documents/extract';
import { AnnexError, buildBooklet, type AnnexInput, type AnnexSource } from './pdf';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const MAX_ANNEXES = 80;
/** סך הקבצים שנטענים לזיכרון לחוברת אחת (pdf-lib מחזיק מקור, אובייקטים ופלט יחד) */
const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
/** תמונה מפוענחת כולה לזיכרון; מעל זה גם קובץ קטן יכול לתפוס גיגה-בייטים */
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_HEIC_BYTES = 15 * 1024 * 1024;
/** טקסט שחולץ (Word, טקסט): בערך 1,000 עמודים */
const MAX_TEXT_CHARS = 2_000_000;

const ERRORS: Record<AnnexError['code'], string> = {
  encrypted: 'הקובץ מוצפן ולא ניתן להעתיק את עמודיו',
  unreadable: 'לא ניתן לקרוא את הקובץ',
  empty: 'אין במסמך תוכן לצירוף',
  'too-many-pages': 'החוברת חורגת מ-2,000 עמודים',
};

class SourceError extends Error {
  constructor(public reason: string) {
    super(reason);
  }
}

interface DocRecord {
  storagePath: string;
  textPath?: string;
  status?: string;
  /** סוג הקובץ לפי המטא-דאטה ב-Storage (שכללי האבטחה אימתו), לא לפי הרשומה שהלקוח כתב */
  contentType: string;
}

async function download(path: string): Promise<Buffer> {
  const [buf] = await getStorage().bucket().file(path).download();
  return buf;
}

/**
 * המרת מסמך לנספח: PDF ותמונות נכנסים כמו שהם; Word, טקסט, ותמונות שאי אפשר להטמיע (TIFF, WebP)
 * נכנסים מהטקסט שחולץ בעיבוד המסמך. PDF מוצפן נופל לטקסט, עם הערה בראש העמוד.
 */
async function toSource(d: DocRecord): Promise<AnnexSource> {
  const text = async () => {
    if (!d.textPath) return '';
    const t = (await download(d.textPath).catch(() => Buffer.from(''))).toString('utf8');
    if (t.length > MAX_TEXT_CHARS) throw new SourceError('הטקסט ארוך מדי לחוברת');
    return t;
  };
  const image = (buf: Buffer) => {
    const dim = imageSize(buf);
    if (!dim || dim.width * dim.height > MAX_IMAGE_PIXELS) throw new SourceError('התמונה גדולה מדי או לא תקינה');
    return buf;
  };
  switch (d.contentType) {
    case 'application/pdf':
      return { kind: 'pdf', bytes: await download(d.storagePath), fallbackText: await text() };
    case 'image/png':
      return { kind: 'image', format: 'png', bytes: image(await download(d.storagePath)) };
    case 'image/jpeg':
      return { kind: 'image', format: 'jpeg', bytes: image(await download(d.storagePath)) };
    case 'image/heic':
      return { kind: 'image', format: 'jpeg', bytes: image(await heicToJpeg(await download(d.storagePath))) };
    default:
      // Word, RTF וטקסט: הטקסט שחולץ. TIFF ו-WebP אי אפשר להטמיע, ולכן מצרפים את התמלול עם הערה
      return { kind: 'text', text: await text(), ...(d.contentType.startsWith('image/') ? { note: 'תמלול הטקסט שזוהה בתמונה' } : {}) };
  }
}

async function objectSize(path: string): Promise<{ size: number; contentType: string }> {
  const [meta] = await getStorage().bucket().file(path).getMetadata();
  return { size: Number(meta.size ?? 0), contentType: String(meta.contentType ?? '') };
}

async function canEdit(orgId: string, casePath: string, uid: string) {
  const [member, access] = await Promise.all([getMember(orgId, uid), db.doc(`${casePath}/access/${uid}`).get()]);
  return canEditCase(member, access.get('role'));
}

/**
 * הפקת חוברת נספחים מתוך מסמכי התיק. הקובץ נשמר בתיקיית generated של התיק (קריאה בלבד ללקוח),
 * והרשומה ב-booklets נכתבת יחד עם רישום ביומן.
 */
export const buildAnnexBooklet = onCall(
  { region: REGION, memory: '2GiB', timeoutSeconds: 300, concurrency: 1, maxInstances: 10, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const input = parse(
      z.object({
        orgId: id,
        caseId: id,
        title: z.string().trim().min(1).max(200),
        numbering: z.enum(['decimal', 'hebrew']).default('decimal'),
        startNumber: z.number().int().min(1).max(500).default(1),
        items: z
          .array(z.object({ docId: id, title: z.string().trim().min(1).max(200) }))
          .min(1)
          .max(MAX_ANNEXES),
      }),
      req.data,
    );
    const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
    const [allowed, caseSnap] = await Promise.all([canEdit(input.orgId, casePath, user.uid), db.doc(casePath).get()]);
    if (!allowed) throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
    if (!caseSnap.exists) throw new HttpsError('not-found', 'התיק לא נמצא');
    if (new Set(input.items.map((i) => i.docId)).size !== input.items.length) {
      throw new HttpsError('invalid-argument', 'אותו מסמך נבחר פעמיים');
    }
    await requireQuota(user.uid, 'booklet');

    // המסמכים נטענים רק מתוך התיק הזה; מזהה ממקום אחר פשוט לא יימצא
    const snaps = await db.getAll(...input.items.map((it) => db.doc(`${casePath}/documents/${it.docId}`)));
    const missing = snaps.findIndex((s) => !s.exists);
    if (missing >= 0) throw new HttpsError('not-found', `מסמך ${missing + 1} לא נמצא בתיק`);
    const records: DocRecord[] = [];
    let total = 0;
    for (let i = 0; i < snaps.length; i++) {
      const r = snaps[i].data() as { storagePath?: string; textPath?: string; status?: string };
      // נתיבי הקבצים חייבים להיות בתוך התיק הזה
      if (!r.storagePath?.startsWith(`${casePath}/documents/`) || (r.textPath && !r.textPath.startsWith(`${casePath}/generated/text/`))) {
        throw new HttpsError('failed-precondition', 'נתיב מסמך לא תקין');
      }
      if (r.status !== 'ready') throw new HttpsError('failed-precondition', `${input.items[i].title}: המסמך עדיין לא עובד`);
      // גודל וסוג לפי Storage, לא לפי מה שהלקוח כתב ברשומה
      const file = await objectSize(r.storagePath).catch(() => null);
      if (!file) throw new HttpsError('not-found', `${input.items[i].title}: הקובץ לא נמצא`);
      total += file.size + (r.textPath ? (await objectSize(r.textPath).catch(() => ({ size: 0 }))).size : 0);
      if (file.contentType === 'image/heic' && file.size > MAX_HEIC_BYTES) throw new HttpsError('failed-precondition', `${input.items[i].title}: התמונה גדולה מדי`);
      records.push({ storagePath: r.storagePath, textPath: r.textPath, status: r.status, contentType: file.contentType });
    }
    if (total > MAX_SOURCE_BYTES) throw new HttpsError('resource-exhausted', 'המסמכים שנבחרו גדולים מדי לחוברת אחת (עד 100MB). פצלו לכמה חוברות.');

    const annexes: AnnexInput[] = [];
    for (let i = 0; i < records.length; i++) {
      try {
        annexes.push({ title: input.items[i].title, source: await toSource(records[i]) });
      } catch (err) {
        if (err instanceof SourceError) throw new HttpsError('failed-precondition', `${input.items[i].title}: ${err.reason}`);
        throw err;
      }
    }

    let built;
    try {
      built = await buildBooklet(
        {
          title: input.title,
          caseName: caseSnap.get('title') ?? undefined,
          caseNumber: [caseSnap.get('court'), caseSnap.get('caseNumber')].filter(Boolean).join(' · ') || undefined,
          date: new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' }),
          numbering: input.numbering,
          startNumber: input.startNumber,
        },
        annexes,
      );
    } catch (err) {
      if (err instanceof AnnexError) {
        throw new HttpsError('failed-precondition', `${input.items[err.index].title}: ${ERRORS[err.code]}`, {
          code: err.code,
          index: err.index,
        });
      }
      logger.error('booklet build failed', { orgId: input.orgId, caseId: input.caseId, err: String(err) });
      throw new HttpsError('internal', 'הפקת החוברת נכשלה');
    }

    const ref = db.collection(`${casePath}/booklets`).doc();
    const storagePath = `${casePath}/generated/booklets/${ref.id}.pdf`;
    await getStorage()
      .bucket()
      .file(storagePath)
      .save(Buffer.from(built.bytes), { contentType: 'application/pdf', resumable: false });

    const batch = db.batch();
    batch.set(ref, {
      title: input.title,
      numbering: input.numbering,
      startNumber: input.startNumber,
      items: built.items.map((it, i) => ({ ...it, docId: input.items[i].docId })),
      pageCount: built.pageCount,
      sizeBytes: built.bytes.length,
      storagePath,
      createdBy: user.uid,
      createdAt: FieldValue.serverTimestamp(),
    });
    auditInBatch(batch, input.orgId, {
      action: 'booklet.created',
      actorUid: user.uid,
      caseId: input.caseId,
      details: { targetId: ref.id, annexes: built.items.length, pages: built.pageCount },
    });
    try {
      // ההרשאה נבדקת שוב: ההפקה ארוכה, והשיתוף יכול היה להתבטל בינתיים
      if (!(await canEdit(input.orgId, casePath, user.uid))) throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
      await batch.commit();
    } catch (err) {
      await getStorage().bucket().file(storagePath).delete({ ignoreNotFound: true }).catch(() => undefined);
      throw err;
    }
    return { bookletId: ref.id, pageCount: built.pageCount, fromText: built.items.filter((it) => it.fromText).map((it) => it.title) };
  },
);

/** מחיקת רשומת חוברת (מהלקוח, לפי הכללים) מוחקת גם את הקובץ */
export const onBookletDeleted = onDocumentDeleted(
  { region: REGION, document: 'orgs/{orgId}/cases/{caseId}/booklets/{bookletId}' },
  async (e) => {
    const { orgId, caseId, bookletId } = e.params;
    await getStorage().bucket().file(`orgs/${orgId}/cases/${caseId}/generated/booklets/${bookletId}.pdf`).delete({ ignoreNotFound: true });
  },
);
