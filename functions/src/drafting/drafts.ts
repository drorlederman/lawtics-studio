import { onDocumentCreated, onDocumentDeleted, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase, TRACKS, type Track } from '../lib/roles';
import { claim, PROCESS_OPTS, projectId } from '../documents/pipeline';
import { isThin, MAX_SOURCES, reviewDraft, writeDraft, type DraftInput } from './agent';
import type { Draft } from './schema';
import { buildDocx } from './docx';
import { getOrgTemplate } from './template';
import { citationKey } from './citations';
import { profileToPrompt, type StyleProfile } from './style';
import { requireQuota } from '../lib/quota';
import { consumeUnit, isTrialOnly, refundThinDraft, refundUnit, refundWrongSide } from '../lib/quotas';
import { detectDocType } from './detect';
import { BudgetError, checkBudget, requireBudget, setUsageContext } from '../lib/usage';
import { errorDetail } from '../lib/models';
import { GenerateError } from '../lib/generate';
import { reportFailure } from '../lib/audit';
import { loadSources, readText, sourceRecord } from './sources';
import { deliverResult } from '../channels/deliver';
import type { ChannelOrigin } from '../channels/store';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

const exampleRef = z.object({ kind: z.enum(['personal', 'org', 'global']), id });

interface DraftRequest {
  createdBy: string;
  docType: string;
  track: Track;
  sourceDocIds: string[];
  targetDocId?: string;
  examples: Array<z.infer<typeof exampleRef>>;
  instructions: string;
  useStyle?: boolean;
  side?: string;
}

const draftInput = z.object({
  orgId: id,
  caseId: id,
  sourceDocIds: z.array(id).max(30).default([]),
  // המסמך שהטיוטה מתייחסת אליו ישירות (למשל ההחלטה שעליה מערערים); חייב להיות אחד ממסמכי המקור
  targetDocId: id.optional(),
  examples: z.array(exampleRef).max(5).default([]),
  instructions: z.string().trim().max(5000).default(''),
  useStyle: z.boolean().default(true),
  /** מטעם מי לכתוב, אם נקבע לפני הכתיבה */
  side: z.string().trim().max(100).optional(),
});

/** בקשת ניסוח: נשמרת כרשומה בתיק, והסוכן רץ ברקע (הטריגר למטה) */
export const requestDraft = onCall(
  { region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    return { draftId: await createDraft(user.uid, parse(draftInput, req.data)) };
  },
);

/** הבדיקות והכתיבה עצמן, משותפות לאתר ולערוצי ההודעות. מי שקורא אחראי שהמשתמש מאומת. */
export async function createDraft(uid: string, input: z.infer<typeof draftInput>, channel?: ChannelOrigin): Promise<string> {
  const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
  const [member, access, caseSnap] = await Promise.all([
    getMember(input.orgId, uid),
    db.doc(`${casePath}/access/${uid}`).get(),
    db.doc(casePath).get(),
  ]);
  if (!canEditCase(member, access.get('role'))) throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
  if (!caseSnap.exists) throw new HttpsError('not-found', 'התיק לא נמצא');
  if (input.targetDocId && !input.sourceDocIds.includes(input.targetDocId)) {
    throw new HttpsError('invalid-argument', 'המסמך המרכזי חייב להיות אחד ממסמכי המקור');
  }
  if (input.instructions.length < 10) {
    throw new HttpsError('invalid-argument', 'כתבו בשדה "מה צריך לנסח?" איזה מסמך צריך');
  }
  const track: Track = TRACKS.includes(caseSnap.get('track')) ? caseSnap.get('track') : 'private';
  // הצד שנקבע לתיק בשיחה עם הבוט תקף גם לטיוטות מהאתר
  const side = track === 'judicial' ? '' : input.side || String(caseSnap.get('represents') ?? '');
  await requireQuota(uid, 'draft');
  await requireBudget(input.orgId, uid);
  await consumeUnit(input.orgId, uid, 'drafts');

  const ref = db.collection(`${casePath}/drafts`).doc();
  const batch = db.batch();
  batch.set(ref, {
    createdBy: uid,
    // סוג המסמך נקבע רק לפי הטקסט שהמשתמש כתב, בזמן הניסוח
    docType: '',
    track,
    sourceDocIds: [...new Set(input.sourceDocIds)],
    ...(input.targetDocId ? { targetDocId: input.targetDocId } : {}),
    examples: input.examples,
    instructions: input.instructions,
    useStyle: input.useStyle,
    ...(side ? { side } : {}),
    ...(channel ? { channel } : {}),
    status: 'queued',
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.collection(`orgs/${input.orgId}/audit`).doc(), {
    action: 'draft.requested',
    actorUid: uid,
    caseId: input.caseId,
    details: { targetId: ref.id },
    at: FieldValue.serverTimestamp(),
  });
  await batch.commit();
  return ref.id;
}

/** טוען את הדוגמאות שהמשתמש בחר, רק ממקורות שמותר לו לקרוא */
async function loadExamples(orgId: string, uid: string, refs: DraftRequest['examples']) {
  const out: DraftInput['examples'] = [];
  if (await isTrialOnly(uid)) refs = refs.filter((r) => r.kind === 'personal' || r.kind === 'org');
  for (const r of refs) {
    if (r.kind === 'personal') {
      const s = await db.doc(`users/${uid}/examples/${r.id}`).get();
      if (!s.exists) continue;
      out.push({ title: s.get('title') ?? s.get('name'), docType: s.get('docType'), text: (await readText(`users/${uid}/generated/examples/${r.id}.txt`)) ?? '' });
    } else if (r.kind === 'org') {
      const s = await db.doc(`orgs/${orgId}/library/${r.id}`).get();
      if (!s.exists) continue;
      out.push({ title: s.get('title') ?? s.get('name'), docType: s.get('docType'), text: (await readText(`orgs/${orgId}/generated/library/${r.id}.txt`)) ?? '' });
    } else {
      const [meta, content] = await Promise.all([
        db.doc(`globalLibrary/${r.id}`).get(),
        db.doc(`globalLibrary/${r.id}/content/text`).get(),
      ]);
      if (!meta.exists) continue;
      out.push({ title: meta.get('title'), docType: meta.get('docType'), text: String(content.get('text') ?? '') });
    }
  }
  return out.filter((e) => e.text.trim());
}

interface Keys {
  orgId: string;
  caseId: string;
  draftId: string;
}
const casePathOf = (k: Keys) => `orgs/${k.orgId}/cases/${k.caseId}`;

/** ההרשאה נבדקת שוב לפני כל שלב: ייתכן שהגישה הוסרה מאז הבקשה. מחזיר את פרטי התיק. */
async function authorize(k: Keys, uid: string): Promise<FirebaseFirestore.DocumentData> {
  const [member, access, caseSnap] = await Promise.all([
    getMember(k.orgId, uid),
    db.doc(`${casePathOf(k)}/access/${uid}`).get(),
    db.doc(casePathOf(k)).get(),
  ]);
  if (!canEditCase(member, access.get('role'))) throw new Error('requester lost access');
  return caseSnap.data() ?? {};
}

/** החומר לכתיבה ולביקורת. נבנה באותו אופן בשני השלבים, כדי שהשני יקרא אותו מהמטמון. */
async function gather(k: Keys, req: DraftRequest, c: FirebaseFirestore.DocumentData) {
  const loaded = await loadSources(casePathOf(k), req.sourceDocIds, req.targetDocId);
  // פרופיל הסגנון של מבקש הטיוטה (אם בנה כזה וביקש להשתמש בו)
  let styleProfile: string | undefined;
  if (req.useStyle !== false) {
    const sp = await db.doc(`users/${req.createdBy}/styleProfile/current`).get();
    if (sp.exists) styleProfile = profileToPrompt(sp.data() as StyleProfile);
  }
  const input: DraftInput = {
    styleProfile,
    track: req.track,
    docType: req.docType,
    side: req.side,
    instructions: req.instructions,
    caseInfo: {
      title: c.title,
      caseNumber: c.caseNumber,
      court: c.court,
      judge: c.judge,
      field: c.field,
      parties: c.parties,
    },
    sources: loaded.sources,
    examples: await loadExamples(k.orgId, req.createdBy, req.examples),
  };
  return { loaded, input };
}

class WrongSideError extends Error {}

async function failDraft(k: Keys, uid: string, err: unknown) {
  const msg = String(err);
  logger.error('drafting failed', { ...k, err: msg });
  const wrong = err instanceof WrongSideError;
  const refunded = wrong && (await refundWrongSide(k.orgId, uid).catch(() => false));
  const code = err instanceof BudgetError ? 'budget' : err instanceof GenerateError ? err.code : wrong ? 'wrong-side' : msg.includes('sources-unread') ? 'sources-unread' : 'failed';
  await db
    .doc(`${casePathOf(k)}/drafts/${k.draftId}`)
    .update({ status: 'failed', stage: FieldValue.delete(), processingError: code, processingErrorDetail: errorDetail(err), processingStartedAt: FieldValue.delete(), ...(wrong ? { draft: FieldValue.delete(), refunded } : {}) })
    .catch(() => undefined);
  await reportFailure('draft', { orgId: k.orgId, caseId: k.caseId, uid, id: k.draftId, code, err });
  if (!wrong) await refundUnit(k.orgId, uid, 'drafts').catch((e) => logger.error('refund failed', { err: String(e) }));
  await deliverResult('draft', { orgId: k.orgId, caseId: k.caseId }, k.draftId);
}

/**
 * שלב הכתיבה. בסופו הטיוטה נשמרת וממתינה לביקורת (onDraftWritten), שרצה בהפעלה נפרדת:
 * כל הפעלה מוגבלת ל-9 דקות, וכתיבה ארוכה לא הייתה משאירה לביקורת זמן.
 */
export const onDraftRequested = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/cases/{caseId}/drafts/{draftId}' },
  async (event) => {
    const k: Keys = event.params;
    const ref = db.doc(`${casePathOf(k)}/drafts/${k.draftId}`);
    const req = await claim<DraftRequest>(ref);
    if (!req) return;
    setUsageContext({ orgId: k.orgId, uid: req.createdBy, feature: 'draft' });
    try {
      await checkBudget(k.orgId, req.createdBy);
      const c = await authorize(k, req.createdBy);
      // סוג המסמך לא נבחר: מזהים אותו מההנחיות ושומרים ברשומה כדי שיוצג ברשימה
      if (!req.docType) {
        req.docType = (await detectDocType(req.instructions, req.track)).docType || 'מסמך משפטי';
        await ref.update({ docType: req.docType, docTypeDetected: true });
      }
      const { loaded, input } = await gather(k, req, c);
      const { sources, unread } = loaded;
      if (!sources.length && unread.length) throw new Error('sources-unread');

      const draft = await writeDraft(projectId(), input);
      // מספרים בלבד, בלי תוכן: כדי שאפשר יהיה להבין מהיומן למה טיוטה יצאה דלה
      logger.info('draft written', { ...k, sources: sources.length, unread: unread.length, chars: sources.reduce((n, s) => n + s.text.length, 0), target: sources.some((s) => s.target), thin: isThin(draft) });
      // הטיוטה נמחקה בזמן הניסוח: לא כותבים כלום
      if (!(await ref.get()).exists) return;
      await ref.update({
        stage: 'review-queued',
        draft,
        ...sourceRecord(loaded, MAX_SOURCES),
        sourcesUsed: sources.length,
        processingStartedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      await failDraft(k, req.createdBy, err);
    }
  },
);

/** לוקח את הטיוטה לביקורת פעם אחת בלבד, גם אם הטריגר נשלח פעמיים */
async function claimReview(ref: FirebaseFirestore.DocumentReference) {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.get('status') !== 'processing' || snap.get('stage') !== 'review-queued') return null;
    tx.update(ref, { stage: 'review', processingStartedAt: FieldValue.serverTimestamp() });
    return snap.data() as DraftRequest & { draft: Draft };
  });
}

/** שלב הביקורת והמסירה. ביקורת שנכשלה לא מפילה את הטיוטה: היא נמסרת כפי שנכתבה, עם הערה. */
export const onDraftWritten = onDocumentUpdated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/cases/{caseId}/drafts/{draftId}' },
  async (event) => {
    if (event.data?.after.get('stage') !== 'review-queued') return;
    const k: Keys = event.params;
    const { orgId, caseId, draftId } = k;
    const casePath = casePathOf(k);
    const ref = db.doc(`${casePath}/drafts/${draftId}`);
    const req = await claimReview(ref);
    if (!req) return;
    setUsageContext({ orgId, uid: req.createdBy, feature: 'draft' });
    try {
      const c = await authorize(k, req.createdBy);
      let draft = req.draft;
      let wrongSide = false;
      let review: { done: boolean; changes: string[] } = { done: false, changes: [] };
      try {
        const reviewed = await reviewDraft((await gather(k, req, c)).input, draft);
        draft = reviewed.draft;
        review = { done: true, changes: reviewed.changes };
        wrongSide = !!req.side && reviewed.wrongSide;
      } catch (err) {
        logger.warn('draft review failed, delivering as written', { ...k, err: errorDetail(err) });
      }
      // מסמך לטובת הצד הלא נכון לא נמסר
      if (wrongSide) throw new WrongSideError('wrong-side');
      const docxPath = `${casePath}/generated/drafts/${draftId}.docx`;
      await getStorage()
        .bucket()
        .file(docxPath)
        .save(await buildDocx(draft, await getOrgTemplate(orgId)), {
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          resumable: false,
        });
      // הטיוטה נמחקה בזמן הביקורת: לא כותבים כלום
      if (!(await ref.get()).exists) {
        await getStorage().bucket().file(docxPath).delete({ ignoreNotFound: true });
        return;
      }
      // כל הפניה נשמרת בלשונית "פסיקה". הפניה קיימת לא נדרסת (גם לא האימות שלה), רק נרשם שהופיעה בטיוטה נוספת.
      for (const ct of draft.citations) {
        const key = citationKey(ct.citation);
        if (!key) continue;
        const lawRef = db.doc(`${casePath}/caselaw/${key}`);
        await db.runTransaction(async (tx) => {
          const cur = await tx.get(lawRef);
          if (cur.exists) {
            tx.update(lawRef, { draftIds: FieldValue.arrayUnion(draftId), updatedAt: FieldValue.serverTimestamp() });
          } else {
            tx.set(lawRef, {
              citation: ct.citation.trim().slice(0, 500),
              kind: ct.kind,
              draftIds: [draftId],
              source: 'draft',
              verified: false,
              createdAt: FieldValue.serverTimestamp(),
            });
          }
        });
      }
      const thin = isThin(draft);
      logger.info('draft reviewed', { ...k, done: review.done, changes: review.changes.length, thin });
      const refunded = thin && (await refundThinDraft(orgId, req.createdBy).catch(() => false));
      await ref.update({
        status: 'ready',
        stage: FieldValue.delete(),
        thin,
        refunded,
        review,
        draft,
        docxPath,
        completedAt: FieldValue.serverTimestamp(),
        processingStartedAt: FieldValue.delete(),
      });
    } catch (err) {
      await failDraft(k, req.createdBy, err);
      return;
    }
    await deliverResult('draft', { orgId, caseId }, draftId);
  },
);

/** מחיקת טיוטה: מוחקים גם את קובץ ה-Word שנוצר */
export const onDraftDeleted = onDocumentDeleted(
  { region: REGION, document: 'orgs/{orgId}/cases/{caseId}/drafts/{draftId}' },
  async (e) => {
    const { orgId, caseId, draftId } = e.params;
    await getStorage().bucket().file(`orgs/${orgId}/cases/${caseId}/generated/drafts/${draftId}.docx`).delete({ ignoreNotFound: true });
  },
);
