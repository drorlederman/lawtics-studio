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
import { MAX_SOURCES, planEdits } from './agent';
import { loadSources, sourceRecord } from '../drafting/sources';
import { applyEdits, readDocx } from './ooxml';
import { errorDetail } from '../lib/models';
import { GenerateError } from '../lib/generate';
import { reportFailure } from '../lib/audit';
import { BudgetError, checkBudget, requireBudget, setUsageContext } from '../lib/usage';
import { requireQuota } from '../lib/quota';
import { consumeUnit, refundUnit } from '../lib/quotas';
import { deliverResult } from '../channels/deliver';
import type { ChannelOrigin } from '../channels/store';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MAX_DOCX_BYTES = 20 * 1024 * 1024;

/** מקור העריכה: מסמך שהועלה לתיק, טיוטה שנוצרה, או תוצאה של עריכה קודמת */
const sourceSchema = z.object({ kind: z.enum(['document', 'draft', 'edit']), id });
type Source = z.infer<typeof sourceSchema>;

interface EditRequest {
  createdBy: string;
  source: Source;
  sourceName: string;
  instructions: string;
  mode: 'track' | 'direct';
  withComments: boolean;
  /** לבצע את הערות השוליים שבקובץ. לפי בקשה מפורשת בלבד: קובץ מהצד השני יכול להכיל הערות שלו */
  applyComments?: boolean;
  author: string;
}

/**
 * הנתיב ב-Storage נגזר בשרת. גם כשהוא נלקח מרשומת מסמך, בודקים שהוא בתיקיית המסמכים של התיק,
 * כדי שרשומה לא תוכל להפנות לקובץ של תיק אחר.
 */
async function resolveSource(casePath: string, src: Source): Promise<{ path: string; name: string } | null> {
  if (src.kind === 'document') {
    const d = await db.doc(`${casePath}/documents/${src.id}`).get();
    if (!d.exists) return null;
    const path = String(d.get('storagePath') ?? '');
    const name = String(d.get('name') ?? '');
    const isDocx = d.get('contentType') === DOCX || /\.docx$/i.test(name);
    if (!isDocx || !path.startsWith(`${casePath}/documents/`) || path.includes('..')) return null;
    return { path, name: d.get('title') || name };
  }
  const coll = src.kind === 'draft' ? 'drafts' : 'edits';
  const d = await db.doc(`${casePath}/${coll}/${src.id}`).get();
  if (!d.exists || d.get('status') !== 'ready') return null;
  const name = src.kind === 'draft' ? `טיוטה: ${d.get('docType') ?? ''}` : `עריכה של ${d.get('sourceName') ?? 'מסמך'}`;
  return { path: `${casePath}/generated/${coll}/${src.id}.docx`, name };
}

const MAX_CASE_DOCS = 30;

/** מסמכי התיק האחרונים, בלי המסמך שנערך. המסמך שעליו עונה הטיוטה, אם ידוע, ראשון בתקציב. */
async function caseSources(casePath: string, src: Source) {
  const [docs, origin] = await Promise.all([
    db.collection(`${casePath}/documents`).where('status', '==', 'ready').select('uploadedAt').get(),
    originOf(casePath, src),
  ]);
  const at = (d: FirebaseFirestore.DocumentSnapshot) => (d.get('uploadedAt') as FirebaseFirestore.Timestamp | undefined)?.toMillis?.() ?? 0;
  const ids = [...docs.docs].sort((a, b) => at(b) - at(a)).map((d) => d.id).filter((x) => x !== origin.documentId);
  const target = origin.targetId && ids.includes(origin.targetId) ? origin.targetId : undefined;
  const picked = [...(target ? [target] : []), ...ids.filter((x) => x !== target)].slice(0, MAX_CASE_DOCS);
  return loadSources(casePath, picked, target);
}

/** עריכה של עריכה: חוזרים אחורה עד הטיוטה או הקובץ המקורי */
async function originOf(casePath: string, src: Source): Promise<{ documentId?: string; targetId?: string }> {
  let cur = src;
  for (let i = 0; i < 20 && cur.kind === 'edit'; i++) {
    const next = (await db.doc(`${casePath}/edits/${cur.id}`).get()).get('source') as Source | undefined;
    if (!next) return {};
    cur = next;
  }
  if (cur.kind === 'document') return { documentId: cur.id };
  if (cur.kind === 'draft') return { targetId: (await db.doc(`${casePath}/drafts/${cur.id}`).get()).get('targetDocId') };
  return {};
}

const editInput = z.object({
  orgId: id,
  caseId: id,
  source: sourceSchema,
  instructions: z.string().trim().max(5000).default(''),
  mode: z.enum(['track', 'direct']).default('track'),
  withComments: z.boolean().default(true),
  applyComments: z.boolean().default(false),
  author: z.string().trim().max(100).default(''),
});

export const requestEdit = onCall(
  { region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const input = parse(editInput, req.data);
    const author = input.author || String(req.auth?.token.name ?? '') || 'Lawtics';
    return { editId: await createEdit(user.uid, { ...input, author }) };
  },
);

/** הבדיקות והכתיבה עצמן, משותפות לאתר ולערוצי ההודעות. מי שקורא אחראי שהמשתמש מאומת. */
export async function createEdit(uid: string, input: z.infer<typeof editInput>, channel?: ChannelOrigin): Promise<string> {
  const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
  const [member, access] = await Promise.all([
    getMember(input.orgId, uid),
    db.doc(`${casePath}/access/${uid}`).get(),
  ]);
  if (!canEditCase(member, access.get('role'))) throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
  const src = await resolveSource(casePath, input.source);
  if (!src) throw new HttpsError('failed-precondition', 'אפשר לערוך רק קובץ Word (DOCX) מהתיק');
  await requireQuota(uid, 'edit');
  await requireBudget(input.orgId, uid);
  await consumeUnit(input.orgId, uid, 'edits');

  const ref = db.collection(`${casePath}/edits`).doc();
  const batch = db.batch();
  batch.set(ref, {
    createdBy: uid,
    source: input.source,
    sourceName: String(src.name).slice(0, 300),
    instructions: input.instructions,
    mode: input.mode,
    withComments: input.withComments,
    applyComments: input.applyComments,
    author: input.author,
    ...(channel ? { channel } : {}),
    status: 'queued',
    createdAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.collection(`orgs/${input.orgId}/audit`).doc(), {
    action: 'edit.requested',
    actorUid: uid,
    caseId: input.caseId,
    details: { targetId: ref.id, source: input.source },
    at: FieldValue.serverTimestamp(),
  });
  await batch.commit();
  return ref.id;
}

export const onEditRequested = onDocumentCreated(
  { ...PROCESS_OPTS, document: 'orgs/{orgId}/cases/{caseId}/edits/{editId}' },
  async (event) => {
    const { orgId, caseId, editId } = event.params;
    const casePath = `orgs/${orgId}/cases/${caseId}`;
    const ref = db.doc(`${casePath}/edits/${editId}`);
    const req = await claim<EditRequest>(ref);
    if (!req) return;
    setUsageContext({ orgId, uid: req.createdBy, feature: 'edit' });
    const bucket = getStorage().bucket();
    try {
      await checkBudget(orgId, req.createdBy);
      const [member, access, caseSnap] = await Promise.all([
        getMember(orgId, req.createdBy),
        db.doc(`${casePath}/access/${req.createdBy}`).get(),
        db.doc(casePath).get(),
      ]);
      if (!canEditCase(member, access.get('role'))) throw new Error('requester lost access');
      const track: Track = TRACKS.includes(caseSnap.get('track')) ? caseSnap.get('track') : 'private';

      const src = await resolveSource(casePath, req.source);
      if (!src) throw new Error('source-missing');
      const file = bucket.file(src.path);
      const [meta] = await file.getMetadata();
      if (Number(meta.size ?? 0) > MAX_DOCX_BYTES) throw new Error('source-too-large');
      const [buf] = await file.download();

      const content = await readDocx(buf);
      const userComments = req.applyComments ? content.comments : [];
      // ביקשו לבצע הערות ואין כאלה: לא מריצים במקום זה הגהה כללית שלא ביקשו
      if (req.applyComments && !req.instructions && !userComments.some((c) => !c.system)) throw new Error('no-comments');
      // מסמכי התיק נכנסים רק לבקשה שהמשתמש כתב בעצמו, כולל מסמכים שנוספו אחרי הטיוטה.
      // הערות שבקובץ יכולות להיות של הצד השני, ולכן ביצוע הערות לא מקבל את חומר התיק
      const loaded = req.instructions && !req.applyComments ? await caseSources(casePath, req.source) : null;
      const plan = await planEdits(projectId(), {
        track,
        docTitle: src.name,
        paragraphs: content.paragraphs,
        labels: content.labels,
        userComments,
        instructions: req.instructions,
        withComments: req.withComments,
        sources: loaded?.sources ?? [],
      });
      const result = await applyEdits(
        buf,
        plan.edits,
        req.withComments ? plan.comments : [],
        { mode: req.mode, author: req.author || 'Lawtics', inserts: plan.inserts, resolveComments: plan.handledComments },
      );
      const outputPath = `${casePath}/generated/edits/${editId}.docx`;
      await bucket.file(outputPath).save(result.buffer, { contentType: DOCX, resumable: false });
      if (!(await ref.get()).exists) {
        await bucket.file(outputPath).delete({ ignoreNotFound: true });
        return;
      }
      const failedSet = new Set(result.failed.map((f) => `${f.paragraph}\u0000${f.find}`));
      const failedInserts = new Set<unknown>(result.failedInserts.map((f) => f.insert));
      await ref.update({
        status: 'ready',
        ...(loaded ? sourceRecord(loaded, MAX_SOURCES) : {}),
        summary: plan.summary.slice(0, 2000),
        changes: [
          ...plan.edits.map((e) => ({
            paragraph: e.paragraph,
            find: e.find.slice(0, 1000),
            replace: e.replace.slice(0, 1000),
            reason: e.reason.slice(0, 500),
            applied: !failedSet.has(`${e.paragraph}\u0000${e.find}`),
          })),
          ...plan.inserts.map((e) => ({
            paragraph: e.after,
            find: '',
            replace: e.text.slice(0, 1000),
            reason: e.reason.slice(0, 500),
            applied: !failedInserts.has(e),
          })),
        ]
          .sort((a, b) => a.paragraph - b.paragraph)
          .slice(0, 300),
        applied: result.applied + result.inserted,
        failedCount: result.failed.length + result.failedInserts.length,
        handledComments: plan.handledComments.length,
        comments: result.comments,
        outputPath,
        completedAt: FieldValue.serverTimestamp(),
        processingStartedAt: FieldValue.delete(),
      });
    } catch (err) {
      logger.error('editing failed', { orgId, caseId, editId, err: String(err) });
      const msg = String(err);
      const code = err instanceof BudgetError
        ? 'budget'
        : err instanceof GenerateError
          ? err.code
          : msg.includes('too-large')
            ? 'too-large'
            : msg.includes('not a docx')
              ? 'not-docx'
              : msg.includes('no-comments')
                ? 'no-comments'
                : 'failed';
      await ref
        .update({ status: 'failed', processingError: code, processingErrorDetail: errorDetail(err), processingStartedAt: FieldValue.delete() })
        .catch(() => undefined);
      await reportFailure('edit', { orgId, caseId, uid: req.createdBy, id: editId, code, err });
      await refundUnit(orgId, req.createdBy, 'edits').catch((e) => logger.error('refund failed', { err: String(e) }));
    }
    await deliverResult('edit', { orgId, caseId }, editId);
  },
);

export const onEditDeleted = onDocumentDeleted(
  { region: REGION, document: 'orgs/{orgId}/cases/{caseId}/edits/{editId}' },
  async (e) => {
    const { orgId, caseId, editId } = e.params;
    await getStorage().bucket().file(`orgs/${orgId}/cases/${caseId}/generated/edits/${editId}.docx`).delete({ ignoreNotFound: true });
  },
);
