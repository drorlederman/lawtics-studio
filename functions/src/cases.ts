import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from './config';
import { writeAudit } from './lib/audit';
import { db, FieldValue } from './lib/firebase';
import { getMember, parse, requireUser } from './lib/guard';
import {
  CASE_ROLES,
  CASE_TYPES,
  TRACKS,
  canCreateCase,
  canShareCase,
  caseRoleAllowed,
  isActive,
  type CaseRole,
} from './lib/roles';

const callOpts = () => ({
  region: REGION,
  enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value(),
});

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

const party = z.object({
  name: z.string().trim().min(1).max(300),
  role: z.string().trim().max(100),
});

/**
 * פתיחת תיק. נכתבים יחד: מסמך התיק, הרשאת owner לפותח, ותיעוד ביומן.
 */
export const createCase = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(
    z.object({
      orgId: id,
      title: z.string().trim().min(1).max(300),
      track: z.enum(TRACKS),
      caseType: z.enum(CASE_TYPES),
      field: z.string().trim().max(100).nullish(),
      tags: z.array(z.string().trim().max(50)).max(30).default([]),
      caseNumber: z.string().trim().max(100).nullish(),
      court: z.string().trim().max(200).nullish(),
      judge: z.string().trim().max(200).nullish(),
      parties: z.array(party).max(50).default([]),
      clientId: id.nullish(),
    }),
    req.data,
  );
  const me = await getMember(input.orgId, user.uid);
  if (!canCreateCase(me)) throw new HttpsError('permission-denied', 'רק שותף או מנהל יכולים לפתוח תיק');

  const caseRef = db.collection(`orgs/${input.orgId}/cases`).doc();
  await db.runTransaction(async (tx) => {
    if (input.clientId) {
      const client = await tx.get(db.doc(`orgs/${input.orgId}/clients/${input.clientId}`));
      if (!client.exists) throw new HttpsError('not-found', 'תיק הלקוח לא נמצא');
    }
    // ה-SDK של הלקוח שולח שדות ריקים כ-null; לא שומרים אותם
    const data = Object.fromEntries(
      Object.entries(input).filter(([k, v]) => k !== 'orgId' && v !== null && v !== undefined && v !== ''),
    );
    tx.set(caseRef, {
      ...data,
      status: 'open',
      createdBy: user.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(caseRef.collection('access').doc(user.uid), {
      uid: user.uid,
      orgId: input.orgId,
      caseId: caseRef.id,
      role: 'owner',
      grantedBy: user.uid,
      grantedAt: FieldValue.serverTimestamp(),
    });
    writeAudit(input.orgId, { action: 'case.created', actorUid: user.uid, caseId: caseRef.id }, tx);
  });
  return { caseId: caseRef.id };
});

/** שיתוף תיק עם משתמש בארגון, או שינוי ההרשאה שלו. אחראי תיק בלבד. */
export const shareCase = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId: id, caseId: id, uid: id, role: z.enum(CASE_ROLES) }), req.data);
  return db.runTransaction(async (tx) => {
    const [meSnap, myAccess, targetSnap, caseSnap] = await Promise.all([
      tx.get(db.doc(`orgs/${input.orgId}/members/${user.uid}`)),
      tx.get(db.doc(`orgs/${input.orgId}/cases/${input.caseId}/access/${user.uid}`)),
      tx.get(db.doc(`orgs/${input.orgId}/members/${input.uid}`)),
      tx.get(db.doc(`orgs/${input.orgId}/cases/${input.caseId}`)),
    ]);
    if (!caseSnap.exists) throw new HttpsError('not-found', 'התיק לא נמצא');
    const me = meSnap.data() as Parameters<typeof canShareCase>[0];
    if (!canShareCase(me, myAccess.get('role') as CaseRole | undefined)) {
      throw new HttpsError('permission-denied', 'רק אחראי התיק יכול לשתף אותו');
    }
    // אחראי התיק האחרון לא יכול להוריד את עצמו (או אחראי אחר) להרשאה נמוכה יותר
    if (input.role !== 'owner') {
      const owners = await tx.get(db.collection(`orgs/${input.orgId}/cases/${input.caseId}/access`).where('role', '==', 'owner'));
      const ids = owners.docs.map((d) => d.id);
      if (ids.length === 1 && ids[0] === input.uid) {
        throw new HttpsError('failed-precondition', 'חייב להישאר אחראי תיק אחד לפחות');
      }
    }
    const target = targetSnap.data() as Parameters<typeof isActive>[0];
    if (!isActive(target)) throw new HttpsError('failed-precondition', 'המשתמש אינו חבר פעיל בארגון');
    if (!caseRoleAllowed(target.role, input.role)) {
      throw new HttpsError('failed-precondition', 'התפקיד של המשתמש בארגון לא מאפשר את ההרשאה הזו');
    }
    tx.set(db.doc(`orgs/${input.orgId}/cases/${input.caseId}/access/${input.uid}`), {
      uid: input.uid,
      orgId: input.orgId,
      caseId: input.caseId,
      role: input.role,
      grantedBy: user.uid,
      grantedAt: FieldValue.serverTimestamp(),
    });
    writeAudit(input.orgId, {
      action: 'case.shared',
      actorUid: user.uid,
      targetUid: input.uid,
      caseId: input.caseId,
      details: { role: input.role },
    }, tx);
    return { ok: true };
  });
});

/**
 * אישור לעבוד על התיק דרך ערוצי הודעות (טלגרם). כבוי כברירת מחדל, ורק אחראי התיק מפעיל,
 * כי מהרגע הזה מסמכים של התיק עוברים גם אצל ספק ההודעות.
 */
export const setCaseMessaging = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId: id, caseId: id, enabled: z.boolean() }), req.data);
  return db.runTransaction(async (tx) => {
    const caseRef = db.doc(`orgs/${input.orgId}/cases/${input.caseId}`);
    const [me, access, c] = await Promise.all([
      tx.get(db.doc(`orgs/${input.orgId}/members/${user.uid}`)),
      tx.get(caseRef.collection('access').doc(user.uid)),
      tx.get(caseRef),
    ]);
    if (!canShareCase(me.data() as Parameters<typeof canShareCase>[0], access.get('role') as CaseRole | undefined)) {
      throw new HttpsError('permission-denied', 'רק אחראי התיק יכול לאשר עבודה בטלגרם');
    }
    if (!c.exists) throw new HttpsError('not-found', 'התיק לא נמצא');
    tx.update(caseRef, { messaging: input.enabled });
    writeAudit(input.orgId, { action: 'case.messaging', actorUid: user.uid, caseId: input.caseId, details: { enabled: input.enabled } }, tx);
    return { ok: true };
  });
});

/** הסרת גישה לתיק. אחראי תיק בלבד, ולא ניתן להסיר את האחראי האחרון. */
export const unshareCase = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId: id, caseId: id, uid: id }), req.data);
  return db.runTransaction(async (tx) => {
    const accessCol = db.collection(`orgs/${input.orgId}/cases/${input.caseId}/access`);
    const [meSnap, myAccess, owners] = await Promise.all([
      tx.get(db.doc(`orgs/${input.orgId}/members/${user.uid}`)),
      tx.get(accessCol.doc(user.uid)),
      tx.get(accessCol.where('role', '==', 'owner')),
    ]);
    if (!canShareCase(meSnap.data() as Parameters<typeof canShareCase>[0], myAccess.get('role'))) {
      throw new HttpsError('permission-denied', 'רק אחראי התיק יכול להסיר גישה');
    }
    const ownerIds = owners.docs.map((d) => d.id);
    if (ownerIds.length === 1 && ownerIds[0] === input.uid) {
      throw new HttpsError('failed-precondition', 'חייב להישאר אחראי תיק אחד לפחות');
    }
    tx.delete(accessCol.doc(input.uid));
    writeAudit(input.orgId, {
      action: 'case.unshared',
      actorUid: user.uid,
      targetUid: input.uid,
      caseId: input.caseId,
    }, tx);
    return { ok: true };
  });
});
