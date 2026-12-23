import { onDocumentCreated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase, TRACKS, type Track } from '../lib/roles';
import { claim, PROCESS_OPTS, projectId } from '../documents/pipeline';
import { writeDraft, type DraftInput } from './agent';
import { buildDocx } from './docx';
import { getOrgTemplate } from './template';
import { citationKey } from './citations';
import { profileToPrompt, type StyleProfile } from './style';
import { requireQuota } from '../lib/quota';
import { consumeUnit, isTrialOnly, refundUnit } from '../lib/quotas';
import { detectDocType } from './detect';
import { BudgetError, checkBudget, requireBudget, setUsageContext } from '../lib/usage';
import { errorDetail } from '../lib/models';
import { protocolForPrompt, type Protocol } from '../documents/protocol';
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

async function readProtocol(path: string): Promise<string> {
  try {
    return protocolForPrompt(JSON.parse(await readText(path)) as Protocol);
  } catch {
    return '';
  }
}

async function readText(path: string): Promise<string> {
  try {
    const [buf] = await getStorage().bucket().file(path).download();
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

/** טוען את הדוגמאות שהמשתמש בחר, רק ממקורות שמותר לו לקרוא */
async function loadExamples(orgId: string, uid: string, refs: DraftRequest['examples']) {
  const out: DraftInput['examples'] = [];
  if (await isTrialOnly(uid)) refs = refs.filter((r) => r.kind === 'personal' || r.kind === 'org');
  for (const r of refs) {
    if (r.kind === 'personal') {
      const s = await db.doc(`users/${uid}/examples/${r.id}`).get();
      if (!s.exists) continue;
      out.push({ title: s.get('title') ?? s.get('name'), docType: s.get('docType'), text: await readText(`users/${uid}/generated/examples/${r.id}.txt`) });
    } else if (r.kind === 'org') {
      const s = await db.doc(`orgs/${orgId}/library/${r.id}`).get();
      if (!s.exists) continue;
      out.push({ title: s.get('title') ?? s.get('name'), docType: s.get('docType'), text: await readText(`orgs/${orgId}/generated/library/${r.id}.txt`) });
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

export const onDraftRequested = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/cases/{caseId}/drafts/{draftId}' },
  async (event) => {
    const { orgId, caseId, draftId } = event.params;
    const casePath = `orgs/${orgId}/cases/${caseId}`;
    const ref = db.doc(`${casePath}/drafts/${draftId}`);
    const req = await claim<DraftRequest>(ref);
    if (!req) return;
    setUsageContext({ orgId, uid: req.createdBy, feature: 'draft' });
    try {
      await checkBudget(orgId, req.createdBy);
      // הרשאה נבדקת שוב: ייתכן שהגישה הוסרה מאז הבקשה
      const [member, access, caseSnap] = await Promise.all([
        getMember(orgId, req.createdBy),
        db.doc(`${casePath}/access/${req.createdBy}`).get(),
        db.doc(casePath).get(),
      ]);
      if (!canEditCase(member, access.get('role'))) throw new Error('requester lost access');
      const c = caseSnap.data() ?? {};

      const sources: DraftInput['sources'] = [];
      for (const docId of req.sourceDocIds) {
        const d = await db.doc(`${casePath}/documents/${docId}`).get();
        if (!d.exists) continue;
        // פרוטוקול מפוענח: כל קטע עם עמוד, שורה ודובר, כדי שהטיוטה תצטט במדויק
        const proto = d.get('protocol.path') as string | undefined;
        const protoText = proto === `${casePath}/generated/protocol/${docId}.json` ? await readProtocol(proto) : '';
        const text = protoText || (await readText(`${casePath}/generated/text/${docId}.txt`)).replace(/\f/g, '\n');
        if (text.trim()) sources.push({ title: d.get('title') || d.get('name'), docType: d.get('docType'), text, target: docId === req.targetDocId });
      }

      // פרופיל הסגנון של מבקש הטיוטה (אם בנה כזה וביקש להשתמש בו)
      let styleProfile: string | undefined;
      if (req.useStyle !== false) {
        const sp = await db.doc(`users/${req.createdBy}/styleProfile/current`).get();
        if (sp.exists) styleProfile = profileToPrompt(sp.data() as StyleProfile);
      }

      // סוג המסמך לא נבחר: מזהים אותו מההנחיות ושומרים ברשומה כדי שיוצג ברשימה
      let docType = req.docType;
      if (!docType) {
        docType = (await detectDocType(req.instructions, req.track)).docType || 'מסמך משפטי';
        await ref.update({ docType, docTypeDetected: true });
      }

      const draft = await writeDraft(projectId(), {
        styleProfile,
        track: req.track,
        docType,
        instructions: req.instructions,
        caseInfo: {
          title: c.title,
          caseNumber: c.caseNumber,
          court: c.court,
          judge: c.judge,
          field: c.field,
          parties: c.parties,
        },
        sources,
        examples: await loadExamples(orgId, req.createdBy, req.examples),
      });
      const docxPath = `${casePath}/generated/drafts/${draftId}.docx`;
      await getStorage()
        .bucket()
        .file(docxPath)
        .save(await buildDocx(draft, await getOrgTemplate(orgId)), {
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          resumable: false,
        });
      // הטיוטה נמחקה בזמן הניסוח: לא כותבים כלום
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
      await ref.update({
        status: 'ready',
        draft,
        docxPath,
        sourcesUsed: sources.length,
        completedAt: FieldValue.serverTimestamp(),
        processingStartedAt: FieldValue.delete(),
      });
    } catch (err) {
      logger.error('drafting failed', { orgId, caseId, draftId, err: String(err) });
      const msg = String(err);
      const code = err instanceof BudgetError ? 'budget' : msg.includes('refused') ? 'refused' : msg.includes('too-long') ? 'too-long' : /429|quota exceeded/i.test(msg) ? 'model-quota' : 'failed';
      await ref
        .update({ status: 'failed', processingError: code, processingErrorDetail: errorDetail(err), processingStartedAt: FieldValue.delete() })
        .catch(() => undefined);
      await refundUnit(orgId, req.createdBy, 'drafts').catch((e) => logger.error('refund failed', { err: String(e) }));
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
