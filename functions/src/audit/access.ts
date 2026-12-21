import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { writeAudit, type AuditAction } from '../lib/audit';
import { db, Timestamp } from '../lib/firebase';
import { getMember, parse, requireUser } from '../lib/guard';
import { isActive } from '../lib/roles';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** פעולות שהלקוח מדווח עליהן, והאוסף שבו היעד חייב להתקיים */
const ACCESS: Record<string, { action: AuditAction; coll: string | null }> = {
  'case.viewed': { action: 'case.viewed', coll: null },
  'document.downloaded': { action: 'document.downloaded', coll: 'documents' },
  'draft.viewed': { action: 'draft.viewed', coll: 'drafts' },
  'draft.downloaded': { action: 'draft.downloaded', coll: 'drafts' },
  'edit.downloaded': { action: 'edit.downloaded', coll: 'edits' },
  'booklet.downloaded': { action: 'booklet.downloaded', coll: 'booklets' },
  'protocol.viewed': { action: 'protocol.viewed', coll: 'documents' },
};

/** צפייה חוזרת באותו דבר בתוך החלון הזה נרשמת פעם אחת. הורדות נרשמות תמיד. */
const VIEW_WINDOW_MS = 30 * 60 * 1000;

/** תקרה לרישומים ממשתמש אחד, כדי שאי אפשר יהיה להציף את היומן */
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_MAX = 600;

/**
 * רישום צפייה והורדה ביומן. הלקוח קורא לפונקציה לפני שהוא מוריד קובץ ולא מוריד אם הרישום נכשל.
 * מי שמבצע, האם יש לו גישה לתיק והאם היעד קיים נקבעים בשרת, לא בלקוח.
 */
export const recordAccess = onCall(
  { region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const input = parse(
      z.object({
        orgId: id,
        caseId: id,
        action: z.enum(Object.keys(ACCESS) as [string, ...string[]]),
        targetId: id.optional(),
      }),
      req.data,
    );
    const spec = ACCESS[input.action];
    const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
    const [member, access] = await Promise.all([
      getMember(input.orgId, user.uid),
      db.doc(`${casePath}/access/${user.uid}`).get(),
    ]);
    if (!isActive(member) || !access.exists) throw new HttpsError('permission-denied', 'אין גישה לתיק');
    if (!spec.coll && input.targetId) throw new HttpsError('invalid-argument', 'פעולה זו אינה מקבלת מזהה');
    if (spec.coll) {
      if (!input.targetId) throw new HttpsError('invalid-argument', 'חסר מזהה');
      const t = await db.doc(`${casePath}/${spec.coll}/${input.targetId}`).get();
      if (!t.exists) throw new HttpsError('not-found', 'הפריט לא נמצא');
    }
    const event = {
      action: spec.action,
      actorUid: user.uid,
      caseId: input.caseId,
      ...(input.targetId ? { details: { targetId: input.targetId } } : {}),
    };

    const isView = spec.action.endsWith('.viewed');
    const key = createHash('sha256').update([user.uid, input.caseId, input.action, input.targetId ?? ''].join('|')).digest('hex').slice(0, 40);
    const throttle = db.doc(`orgs/${input.orgId}/auditThrottle/${key}`);
    const rate = db.doc(`orgs/${input.orgId}/auditThrottle/rate-${user.uid}`);
    const now = Date.now();
    // expireAt: מדיניות TTL ב-Firestore מוחקת את המונים הישנים
    const expireAt = Timestamp.fromMillis(now + 2 * RATE_WINDOW_MS);
    await db.runTransaction(async (tx) => {
      const [cur, r] = await Promise.all([isView ? tx.get(throttle) : null, tx.get(rate)]);
      const start = r.get('start')?.toMillis?.() ?? 0;
      const count = now - start < RATE_WINDOW_MS ? Number(r.get('count') ?? 0) : 0;
      if (count >= RATE_MAX) throw new HttpsError('resource-exhausted', 'יותר מדי פעולות בזמן קצר. נסו שוב בעוד כמה דקות.');
      if (isView && now - (cur?.get('at')?.toMillis?.() ?? 0) < VIEW_WINDOW_MS) return;
      tx.set(rate, count ? { start: r.get('start'), count: count + 1, expireAt } : { start: Timestamp.fromMillis(now), count: 1, expireAt });
      if (isView) tx.set(throttle, { at: Timestamp.fromMillis(now), expireAt });
      writeAudit(input.orgId, event, tx);
    });
    return { ok: true };
  },
);
