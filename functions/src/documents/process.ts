import { onDocumentCreated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase, TRACKS, type Track } from '../lib/roles';
import type { Classification } from './classify';
import { claim, extract, runClassify } from './pipeline';
import { ExtractError } from './extract';
import { errorDetail } from '../lib/models';
import { mergeClassification, type DocFields } from './merge';
import { looksLikeProtocol, parseProtocol } from './protocol';
import { deleteChunks, indexDocument } from './semantic';

import { PROCESS_OPTS } from './pipeline';
import { BudgetError, checkBudget, requireBudget, setUsageContext } from '../lib/usage';
import { sweepGuests } from '../lib/guests';
import { consumeQuota, requireQuota } from '../lib/quota';
import { consumeDocument, QuotaError } from '../lib/quotas';
import { documentFinished } from '../channels/waiting';

/**
 * עיבוד מסמך: חילוץ טקסט (OCR לסריקות), שמירת הטקסט, סיווג אוטומטי ואירועים לציר הזמן.
 * רץ בשרת בלבד; המסמך והטקסט לא יוצאים מאזורי הענן שנבחרו (me-west1, eu).
 */
export async function processDocument(orgId: string, caseId: string, docId: string): Promise<void> {
  const caseRef = db.doc(`orgs/${orgId}/cases/${caseId}`);
  const docRef = caseRef.collection('documents').doc(docId);
  const caseSnap = await caseRef.get();
  if (!caseSnap.exists) return;
  const track: Track = TRACKS.includes(caseSnap.get('track')) ? caseSnap.get('track') : 'private';

  const doc = await claim<DocFields & { name: string; storagePath: string; contentType: string }>(docRef);
  if (!doc) return;

  try {
    const bucket = getStorage().bucket();
    const [buf] = await bucket.file(doc.storagePath).download();
    const ex = await extract(buf, doc.contentType);

    const textPath = `orgs/${orgId}/cases/${caseId}/generated/text/${docId}.txt`;
    const update: Record<string, unknown> = {
      status: 'ready',
      extraction: { method: ex.method, chars: ex.text.length, ...(ex.note ? { note: ex.note } : {}) },
      processedAt: FieldValue.serverTimestamp(),
      processingStartedAt: FieldValue.delete(),
      textPath: FieldValue.delete(),
    };
    if (ex.pageCount) update.pageCount = ex.pageCount;

    if (ex.text.trim()) {
      await bucket.file(textPath).save(ex.text, { contentType: 'text/plain; charset=utf-8', resumable: false });
      update.textPath = textPath;

      // סיווג שנכשל לא מפיל את המסמך: הטקסט כבר נשמר ואפשר להשתמש בו לניסוח ולחיפוש
      try {
        const c = await runClassify(ex.text, doc.name, track);
        // קוראים שוב: ייתכן שהמשתמש תיקן סיווג בזמן העיבוד
        const fresh = ((await docRef.get()).data() ?? doc) as DocFields;
        Object.assign(update, mergeClassification(fresh, c));
        await replaceTimeline(caseRef, docId, c.events);
        update.classificationError = FieldValue.delete();
      } catch (err) {
        logger.error('classification failed', { orgId, caseId, docId, err: String(err) });
        update.classificationError = errorDetail(err);
      }
    }
    // פרוטוקול: חלוקה לדוברים ולעמודים/שורות, לציטוט מדויק בניסוח ובתצוגה
    const protocolPath = `orgs/${orgId}/cases/${caseId}/generated/protocol/${docId}.json`;
    const docType = (update.docType as string | undefined) ?? ((await docRef.get()).get('docType') as string | undefined);
    const parsed = ex.text.trim() && looksLikeProtocol(ex.text, docType) ? parseProtocol(ex.text) : null;
    if (parsed && parsed.segments.length >= 3) {
      await bucket.file(protocolPath).save(JSON.stringify(parsed), { contentType: 'application/json', resumable: false });
      update.protocol = {
        path: protocolPath,
        pages: parsed.pages,
        segments: parsed.segments.length,
        speakers: parsed.speakers.slice(0, 15),
        witnesses: parsed.witnesses.slice(0, 30),
        printedPages: parsed.printedPages,
        lineNumbers: parsed.lineNumbers,
      };
    } else {
      update.protocol = FieldValue.delete();
      await bucket.file(protocolPath).delete({ ignoreNotFound: true });
    }
    await docRef.update(update);

    // חיפוש סמנטי: כשל באינדוקס לא מפיל את המסמך; אפשר להשלים אותו אחר כך מהחיפוש
    const casePath = `orgs/${orgId}/cases/${caseId}`;
    try {
      if (ex.text.trim()) await indexDocument(casePath, docId, ex.text);
      else {
        await deleteChunks(casePath, docId);
        await docRef.update({ indexedAt: FieldValue.delete(), indexedChunks: FieldValue.delete() });
      }
    } catch (err) {
      logger.error('semantic indexing failed', { orgId, caseId, docId, err: String(err) });
      await docRef.update({ indexedAt: FieldValue.delete() }).catch(() => undefined);
    }
  } catch (err) {
    logger.error('document processing failed', { orgId, caseId, docId, err: String(err) });
    // פרטי השגיאה נשארים ביומן השרת; למשתמשים מוצג קוד כללי
    const msg = String(err);
    const code =
      err instanceof ExtractError
        ? err.code
        : msg.includes('classification')
          ? 'classification-failed'
          : /RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|UNAVAILABLE/.test(msg)
            ? 'service-busy'
            : 'processing-failed';
    await docRef
      .update({ status: 'failed', processingError: code, processingErrorDetail: errorDetail(err), processingStartedAt: FieldValue.delete() })
      .catch(() => undefined); // המסמך נמחק בזמן העיבוד
  }
}

async function replaceTimeline(
  caseRef: FirebaseFirestore.DocumentReference,
  docId: string,
  events: Classification['events'],
) {
  const col = caseRef.collection('timeline');
  const old = await col.where('sourceDocId', '==', docId).get();
  const batch = db.batch();
  old.docs.forEach((d) => batch.delete(d.ref));
  events.forEach((e, i) =>
    batch.set(col.doc(`${docId}-${i}`), {
      date: e.date,
      description: e.description,
      sourceDocId: docId,
      source: 'auto',
      createdAt: FieldValue.serverTimestamp(),
    }),
  );
  await batch.commit();
}

export const onDocumentUploaded = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/cases/{caseId}/documents/{docId}' },
  async (event) => {
    const { orgId, caseId, docId } = event.params;
    // עותק מתיק אחר מגיע מוכן, עם הטקסט והסיווג. השדה נכתב רק מהשרת, והכללים חוסמים אותו בהעלאה.
    if (event.data?.get('copiedFrom')) return;
    // מזהה קבוע: טריגר שרץ פעמיים לא כותב את ההעלאה פעמיים ליומן
    const by = event.data?.get('uploadedBy');
    if (typeof by === 'string') {
      await db
        .doc(`orgs/${orgId}/audit/upload-${docId}`)
        .create({ action: 'document.uploaded', actorUid: by, caseId, details: { targetId: docId }, at: FieldValue.serverTimestamp() })
        .catch((err: { code?: number }) => {
          // 6 = ALREADY_EXISTS: הטריגר רץ שוב, הרשומה כבר ביומן
          if (err?.code !== 6) logger.error('upload audit failed', { orgId, caseId, docId, err: String(err) });
        });
    }
    // מכסה יומית למעלה, נגד יצירה המונית של רשומות שמפעילות OCR
    setUsageContext({ orgId, uid: typeof by === 'string' ? by : undefined, feature: 'documents' });
    if (typeof by !== 'string' || !(await consumeQuota(by, 'documentProcessing'))) {
      await event.data?.ref.update({ status: 'failed', processingError: 'quota' }).catch(() => undefined);
      await documentFinished({ orgId, caseId }, docId);
      return;
    }
    try {
      await checkBudget(orgId, by);
      if (event.data) await consumeDocument(orgId, by, event.data.ref);
    } catch (err) {
      if (!(err instanceof BudgetError) && !(err instanceof QuotaError)) throw err;
      await event.data?.ref.update({ status: 'failed', processingError: err instanceof QuotaError ? 'user-quota' : 'budget' }).catch(() => undefined);
      await documentFinished({ orgId, caseId }, docId);
      return;
    }
    await processDocument(orgId, caseId, docId);
    await documentFinished({ orgId, caseId }, docId);
    // גם כשהבוט שקט, מרחבים אנונימיים שלא בשימוש נמחקים בזמן
    await sweepGuests().catch((err) => logger.error('guest sweep failed', { err: String(err).slice(0, 300) }));
  },
);

/** עיבוד חוזר לבקשת עורך או אחראי התיק (למשל אחרי כשל) */
export const reprocessDocument = onCall(
  { ...PROCESS_OPTS, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
    const input = parse(z.object({ orgId: id, caseId: id, docId: id }), req.data);
    const [member, access, docSnap] = await Promise.all([
      getMember(input.orgId, user.uid),
      db.doc(`orgs/${input.orgId}/cases/${input.caseId}/access/${user.uid}`).get(),
      db.doc(`orgs/${input.orgId}/cases/${input.caseId}/documents/${input.docId}`).get(),
    ]);
    if (!canEditCase(member, access.get('role'))) {
      throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
    }
    if (!docSnap.exists) throw new HttpsError('not-found', 'המסמך לא נמצא');
    await requireQuota(user.uid, 'reprocess');
    await requireBudget(input.orgId, user.uid);
    // קובץ שעוד לא נספר (נדחה בגלל מכסה, או שהטריגר עוד לא רץ) נספר עכשיו. מסמך מוכן כבר עובד.
    if (docSnap.get('status') !== 'ready') await consumeDocument(input.orgId, user.uid, docSnap.ref);
    setUsageContext({ orgId: input.orgId, uid: user.uid, feature: 'documents' });
    await processDocument(input.orgId, input.caseId, input.docId);
    await documentFinished({ orgId: input.orgId, caseId: input.caseId }, input.docId);
    return { status: (await docSnap.ref.get()).get('status') };
  },
);

/** מחיקת מסמך: מוחקים גם את הטקסט שחולץ ואת אירועי ציר הזמן שנגזרו ממנו */
export const onDocumentRemoved = onDocumentDeleted(
  { region: REGION, document: 'orgs/{orgId}/cases/{caseId}/documents/{docId}' },
  async (event) => {
    const { orgId, caseId, docId } = event.params;
    const caseRef = db.doc(`orgs/${orgId}/cases/${caseId}`);
    const old = await caseRef.collection('timeline').where('sourceDocId', '==', docId).get();
    const batch = db.batch();
    old.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    await getStorage()
      .bucket()
      .file(`orgs/${orgId}/cases/${caseId}/generated/text/${docId}.txt`)
      .delete({ ignoreNotFound: true });
    await getStorage()
      .bucket()
      .file(`orgs/${orgId}/cases/${caseId}/generated/protocol/${docId}.json`)
      .delete({ ignoreNotFound: true });
    await deleteChunks(`orgs/${orgId}/cases/${caseId}`, docId);
    // טיוטה שחיכתה למסמך הזה יכולה להתחיל
    await documentFinished({ orgId, caseId }, docId);
  },
);
