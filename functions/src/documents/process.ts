import { onDocumentCreated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase, TRACKS, type Track } from '../lib/roles';
import { classify, type Classification } from './classify';
import { docTypesFor } from './doctypes';
import { extractText, type Extracted } from './extract';
import { mergeClassification, type DocFields } from './merge';

const PROCESS_OPTS = { region: REGION, memory: '1GiB' as const, timeoutSeconds: 540 };

/** עיבוד שנתקע (למשל פונקציה שנקטעה) משתחרר אחרי הזמן הזה */
const LEASE_MS = 10 * 60 * 1000;

const projectId = () => process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? '';

/** באמולטור אין גישה ל-Document AI ול-Vertex; מחלצים רק טקסט פשוט ומסווגים בדמה */
async function extract(buf: Buffer, contentType: string): Promise<Extracted> {
  if (isEmulator() && !['text/plain', 'application/rtf'].includes(contentType) && !contentType.includes('wordprocessingml')) {
    return { text: '', method: 'none', note: 'emulator' };
  }
  return extractText(projectId(), buf, contentType);
}

async function runClassify(text: string, fileName: string, track: Track): Promise<Classification> {
  if (isEmulator()) {
    return {
      title: fileName.replace(/\.[^.]+$/, ''),
      docType: 'אחר',
      docDate: '',
      party: '',
      topics: [],
      summary: `סיכום לדוגמה (אמולטור): ${text.slice(0, 120)}`,
      events: [],
    };
  }
  return classify(projectId(), { text, fileName, allowedTypes: docTypesFor(track) });
}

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

  // תופסים את המסמך בטרנזקציה, כדי ששתי ריצות במקביל לא יעבדו אותו פעמיים
  const doc = await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists) return null;
    const started = snap.get('processingStartedAt') as FirebaseFirestore.Timestamp | undefined;
    if (snap.get('status') === 'processing' && started && Date.now() - started.toMillis() < LEASE_MS) return null;
    tx.update(docRef, {
      status: 'processing',
      processingStartedAt: FieldValue.serverTimestamp(),
      processingError: FieldValue.delete(),
    });
    return snap.data() as DocFields & { name: string; storagePath: string; contentType: string };
  });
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

      const c = await runClassify(ex.text, doc.name, track);
      // קוראים שוב: ייתכן שהמשתמש תיקן סיווג בזמן העיבוד
      const fresh = ((await docRef.get()).data() ?? doc) as DocFields;
      Object.assign(update, mergeClassification(fresh, c));
      await replaceTimeline(caseRef, docId, c.events);
    }
    await docRef.update(update);
  } catch (err) {
    logger.error('document processing failed', { orgId, caseId, docId, err: String(err) });
    // פרטי השגיאה נשארים ביומן השרת; למשתמשים מוצג קוד כללי
    const code = String(err).includes('classification') ? 'classification-failed' : 'processing-failed';
    await docRef
      .update({ status: 'failed', processingError: code, processingStartedAt: FieldValue.delete() })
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
    await processDocument(orgId, caseId, docId);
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
    await processDocument(input.orgId, input.caseId, input.docId);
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
  },
);
