import { onDocumentCreated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { isActive, TRACKS, type Track } from '../lib/roles';
import { claim, extract, PROCESS_OPTS, projectId, runClassify } from './pipeline';
import { writeAudit } from '../lib/audit';
import { addedWords, findLeaks, redact, redactShort } from './redact';
import { checkBudget, requireBudget, setUsageContext } from '../lib/usage';
import { consumeQuota, requireQuota } from '../lib/quota';
import { consumeTrialUnit, isTrialOnly } from '../lib/quotas';

/**
 * ספריות דוגמאות:
 * - אישית: users/{uid}/examples/{id}, קבצים תחת users/{uid}/examples/
 * - ארגונית: orgs/{orgId}/library/{id}, קבצים תחת orgs/{orgId}/library/
 * - כללית: globalLibrary/{id}. רק טקסט מושחר, אחרי אישור המגיש ואישור מנהל מערכת.
 */

const MAX_GLOBAL_CHARS = 300_000;
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });

interface Example {
  name: string;
  storagePath: string;
  contentType: string;
  track: Track;
  authorUid?: string;
  status?: string;
  textPath?: string;
  title?: string;
  docType?: string;
  field?: string;
  topics?: string[];
  summary?: string;
  manualOverride?: boolean;
}

/** הנתיבים שהשרת מוכן לגעת בהם עבור דוגמה. לא סומכים על נתיבים שנכתבו ברשומה. */
function pathsFor(e: { kind: 'personal'; uid: string; id: string } | { kind: 'org'; orgId: string; id: string; authorUid?: string }) {
  return e.kind === 'personal'
    ? { filePrefix: `users/${e.uid}/examples/`, textPath: `users/${e.uid}/generated/examples/${e.id}.txt` }
    : {
        filePrefix: `orgs/${e.orgId}/library/${e.authorUid ?? '__none__'}/`,
        textPath: `orgs/${e.orgId}/generated/library/${e.id}.txt`,
      };
}

const safeFile = (p: unknown, prefix: string): p is string =>
  typeof p === 'string' && p.startsWith(prefix) && !p.slice(prefix.length).includes('/') && !p.includes('..');

async function processExample(ref: FirebaseFirestore.DocumentReference, paths: (ex: Example) => { filePrefix: string; textPath: string }) {
  const ex = await claim<Example>(ref);
  if (!ex) return;
  const { filePrefix, textPath } = paths(ex);
  try {
    if (!safeFile(ex.storagePath, filePrefix)) throw new Error('storage path outside the allowed folder');
    const bucket = getStorage().bucket();
    const [buf] = await bucket.file(ex.storagePath).download();
    const out = await extract(buf, ex.contentType);
    const track: Track = TRACKS.includes(ex.track) ? ex.track : 'private';
    const update: Record<string, unknown> = {
      status: 'ready',
      extraction: { method: out.method, chars: out.text.length, ...(out.note ? { note: out.note } : {}) },
      processedAt: FieldValue.serverTimestamp(),
      processingStartedAt: FieldValue.delete(),
      textPath: FieldValue.delete(),
    };
    if (out.text.trim()) {
      await bucket.file(textPath).save(out.text, { contentType: 'text/plain; charset=utf-8', resumable: false });
      update.textPath = textPath;
      const c = await runClassify(out.text, ex.name, track);
      const fresh = ((await ref.get()).data() ?? ex) as Example;
      update.summary = c.summary;
      update.field = c.field;
      if (!fresh.manualOverride) Object.assign(update, { title: c.title, docType: c.docType, topics: c.topics });
    }
    await ref.update(update);
  } catch (err) {
    logger.error('example processing failed', { path: ref.path, err: String(err) });
    await ref
      .update({ status: 'failed', processingError: 'processing-failed', processingStartedAt: FieldValue.delete() })
      .catch(() => undefined);
  }
}

export const onPersonalExampleCreated = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'users/{uid}/examples/{exampleId}' },
  async (e) => {
    const { uid, exampleId } = e.params;
    setUsageContext({ uid, feature: 'library' });
    if (!(await consumeQuota(uid, 'example')) || (await checkBudget(undefined, uid).then(() => consumeTrialUnit(undefined, uid, 'documents')).then(() => false, () => true))) {
      await e.data?.ref.update({ status: 'failed', processingError: 'quota' }).catch(() => undefined);
      return;
    }
    await processExample(db.doc(`users/${uid}/examples/${exampleId}`), () => pathsFor({ kind: 'personal', uid, id: exampleId }));
  },
);

export const onOrgExampleCreated = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/library/{exampleId}' },
  async (e) => {
    const { orgId, exampleId } = e.params;
    const author = e.data?.get('authorUid');
    setUsageContext({ orgId, uid: typeof author === 'string' ? author : undefined, feature: 'library' });
    if (
      typeof author !== 'string' ||
      !(await consumeQuota(author, 'example')) ||
      (await checkBudget(orgId, author).then(() => consumeTrialUnit(orgId, author, 'documents')).then(() => false, () => true))
    ) {
      await e.data?.ref.update({ status: 'failed', processingError: 'quota' }).catch(() => undefined);
      return;
    }
    await processExample(db.doc(`orgs/${orgId}/library/${exampleId}`), (ex) =>
      pathsFor({ kind: 'org', orgId, id: exampleId, authorUid: ex.authorUid }),
    );
  },
);

async function removeFiles(data: FirebaseFirestore.DocumentData | undefined, paths: { filePrefix: string; textPath: string }) {
  const bucket = getStorage().bucket();
  if (safeFile(data?.storagePath, paths.filePrefix)) await bucket.file(data.storagePath).delete({ ignoreNotFound: true });
  await bucket.file(paths.textPath).delete({ ignoreNotFound: true });
}

export const onPersonalExampleDeleted = onDocumentDeleted(
  { region: REGION, document: 'users/{uid}/examples/{exampleId}' },
  async (e) => removeFiles(e.data?.data(), pathsFor({ kind: 'personal', uid: e.params.uid, id: e.params.exampleId })),
);

export const onOrgExampleDeleted = onDocumentDeleted(
  { region: REGION, document: 'orgs/{orgId}/library/{exampleId}' },
  async (e) =>
    removeFiles(
      e.data?.data(),
      pathsFor({ kind: 'org', orgId: e.params.orgId, id: e.params.exampleId, authorUid: e.data?.get('authorUid') }),
    ),
);

/** קריאת דוגמה אישית או ארגונית שהמשתמש רשאי לתרום */
async function loadOwnExample(uid: string, input: { kind: 'personal' | 'org'; orgId?: string | null; exampleId: string }) {
  if (input.kind === 'personal') {
    const snap = await db.doc(`users/${uid}/examples/${input.exampleId}`).get();
    if (!snap.exists) throw new HttpsError('not-found', 'הדוגמה לא נמצאה');
    return { ex: snap.data() as Example, ...pathsFor({ kind: 'personal', uid, id: input.exampleId }) };
  }
  if (!input.orgId) throw new HttpsError('invalid-argument', 'חסר ארגון');
  const [member, snap] = await Promise.all([
    getMember(input.orgId, uid),
    db.doc(`orgs/${input.orgId}/library/${input.exampleId}`).get(),
  ]);
  if (!isActive(member)) throw new HttpsError('permission-denied', 'אין הרשאה לארגון');
  if (!snap.exists) throw new HttpsError('not-found', 'הדוגמה לא נמצאה');
  const ex = snap.data() as Example;
  // רק מי שהעלה את הדוגמה, או מנהל הארגון, יכול לתרום אותה החוצה
  if (ex.authorUid !== uid && member.role !== 'admin') {
    throw new HttpsError('permission-denied', 'רק מי שהעלה את הדוגמה או מנהל הארגון יכולים לתרום אותה');
  }
  const paths = pathsFor({ kind: 'org', orgId: input.orgId, id: input.exampleId, authorUid: ex.authorUid });
  // רשומה שהקובץ שלה לא בתיקיית המחבר לא נתרמת
  if (!safeFile(ex.storagePath, paths.filePrefix)) throw new HttpsError('failed-precondition', 'הדוגמה אינה תקינה');
  return { ex, ...paths };
}

/**
 * שלב 1 בתרומה לספרייה הכללית: השחרה אוטומטית. התוצאה נשמרת כהצעה שרק המגיש רואה.
 */
export const proposeGlobalExample = onCall({ ...callOpts(), memory: '512MiB', timeoutSeconds: 300 }, async (req) => {
  const user = requireUser(req);
  const input = parse(
    z.object({ kind: z.enum(['personal', 'org']), orgId: idSchema.nullish(), exampleId: idSchema }),
    req.data,
  );
  if (await isTrialOnly(user.uid)) throw new HttpsError('failed-precondition', 'הספרייה הכללית פתוחה אחרי תקופת הניסיון');
  const { ex, textPath } = await loadOwnExample(user.uid, input);
  await requireQuota(user.uid, 'globalProposal');
  await requireBudget(input.kind === 'org' ? (input.orgId ?? undefined) : undefined, user.uid);
  setUsageContext({ orgId: input.kind === 'org' ? (input.orgId ?? undefined) : undefined, uid: user.uid, feature: 'library' });
  if (ex.status !== 'ready' || !ex.textPath) throw new HttpsError('failed-precondition', 'הדוגמה עדיין לא עובדה או שאין בה טקסט');

  // הנתיב נגזר בשרת ולא נלקח מהרשומה
  const [buf] = await getStorage().bucket().file(textPath).download();
  const original = buf.toString('utf8').slice(0, MAX_GLOBAL_CHARS);
  let redacted: Awaited<ReturnType<typeof redact>>;
  try {
    redacted = await redact(projectId(), original);
  } catch (err) {
    logger.error('redaction failed', { err: String(err) });
    throw new HttpsError('internal', 'ההשחרה האוטומטית נכשלה. נסו שוב מאוחר יותר.');
  }
  const ref = db.collection('globalSubmissions').doc();
  await ref.set({
    submitterUid: user.uid,
    source: { kind: input.kind, orgId: input.orgId ?? null, exampleId: input.exampleId },
    track: ex.track,
    // גם הכותרת והנושאים עוברים השחרה, כי הם מתפרסמים יחד עם הטקסט
    title: redactShort(String(ex.title ?? ex.name).slice(0, 300), redacted.entities),
    docType: String(ex.docType ?? 'אחר').slice(0, 100),
    field: String(ex.field ?? 'אחר').slice(0, 50),
    topics: (Array.isArray(ex.topics) ? ex.topics : []).slice(0, 6).map((t) => redactShort(String(t).slice(0, 80), redacted.entities)),
    redactedText: redacted.text,
    redactions: redacted.count,
    status: 'awaiting-user',
    createdAt: FieldValue.serverTimestamp(),
  });
  if (input.kind === 'org' && input.orgId) {
    await writeAudit(input.orgId, {
      action: 'library.contributed',
      actorUid: user.uid,
      details: { exampleId: input.exampleId, submissionId: ref.id },
    });
  }
  return { id: ref.id, redactions: redacted.count };
});

/**
 * שלב 2: המגיש בודק את הטקסט המושחר, מתקן אם צריך ומאשר. ההצעה עוברת לאישור מנהל מערכת.
 */
export const confirmGlobalSubmission = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(
    z.object({ id: idSchema, title: z.string().trim().min(1).max(300), text: z.string().min(50).max(MAX_GLOBAL_CHARS) }),
    req.data,
  );
  const ref = db.doc(`globalSubmissions/${input.id}`);
  const snap = await ref.get();
  if (!snap.exists || snap.get('submitterUid') !== user.uid) throw new HttpsError('not-found', 'ההצעה לא נמצאה');
  if (snap.get('status') !== 'awaiting-user') throw new HttpsError('failed-precondition', 'ההצעה כבר נשלחה');
  // אפשר רק למחוק או להשחיר: מילים שלא היו בטקסט שהשרת השחיר נחסמות
  const added = addedWords([String(snap.get('redactedText') ?? ''), String(snap.get('title') ?? '')], `${input.title}\n${input.text}`);
  if (added.length) {
    throw new HttpsError('failed-precondition', 'בשלב הזה אפשר רק למחוק טקסט או להוסיף סימוני השחרה, לא להוסיף מילים חדשות.', {
      added: added.slice(0, 20),
    });
  }
  const leaks = findLeaks(`${input.title}\n${(snap.get('topics') ?? []).join('\n')}\n${input.text}`);
  if (leaks.length) {
    throw new HttpsError('failed-precondition', 'נשארו בטקסט פרטים שנראים מזהים. יש להשחיר אותם לפני השליחה.', { leaks });
  }
  await ref.update({
    title: input.title,
    redactedText: input.text,
    status: 'pending-review',
    confirmedAt: FieldValue.serverTimestamp(),
  });
  return { ok: true };
});

/** מחיקת הצעה שעוד לא פורסמה (על ידי המגיש) */
export const withdrawGlobalSubmission = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ id: idSchema }), req.data);
  const ref = db.doc(`globalSubmissions/${input.id}`);
  const snap = await ref.get();
  if (!snap.exists || snap.get('submitterUid') !== user.uid) throw new HttpsError('not-found', 'ההצעה לא נמצאה');
  if (!['awaiting-user', 'pending-review'].includes(snap.get('status'))) {
    throw new HttpsError('failed-precondition', 'לא ניתן לבטל הצעה שכבר טופלה');
  }
  await ref.delete();
  return { ok: true };
});

/**
 * שלב 3: מנהל מערכת מאשר או דוחה. באישור נוצרת רשומה בספרייה הכללית, בלי פרטי המגיש.
 */
export const reviewGlobalSubmission = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  if (!user.platformAdmin) throw new HttpsError('permission-denied', 'רק מנהל מערכת מאשר דוגמאות לספרייה הכללית');
  const input = parse(z.object({ id: idSchema, approve: z.boolean(), note: z.string().trim().max(500).nullish() }), req.data);
  const ref = db.doc(`globalSubmissions/${input.id}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new HttpsError('not-found', 'ההצעה לא נמצאה');
    if (snap.get('status') !== 'pending-review') throw new HttpsError('failed-precondition', 'ההצעה אינה ממתינה לאישור');
    if (!input.approve) {
      tx.update(ref, { status: 'rejected', reviewNote: input.note ?? null, reviewedAt: FieldValue.serverTimestamp(), reviewedBy: user.uid });
      return { status: 'rejected' };
    }
    const s = snap.data()!;
    const ex = db.collection('globalLibrary').doc();
    tx.set(ex, {
      title: s.title,
      track: s.track,
      docType: s.docType,
      field: s.field,
      topics: s.topics,
      chars: String(s.redactedText).length,
      publishedAt: FieldValue.serverTimestamp(),
    });
    tx.set(ex.collection('content').doc('text'), { text: s.redactedText });
    tx.update(ref, {
      status: 'approved',
      globalId: ex.id,
      reviewNote: input.note ?? null,
      reviewedAt: FieldValue.serverTimestamp(),
      reviewedBy: user.uid,
    });
    return { status: 'approved', globalId: ex.id };
  });
});
