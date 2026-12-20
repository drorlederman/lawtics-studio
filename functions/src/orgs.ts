import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { APP_URL, ENFORCE_APP_CHECK, INVITE_TTL_DAYS, REGION, isEmulator } from './config';
import { auditInBatch, writeAudit, type AuditEvent } from './lib/audit';
import { db, FieldValue, Timestamp } from './lib/firebase';
import { getMember, parse, requireUser } from './lib/guard';
import {
  ORG_ROLES,
  TRACKS,
  canManageMembers,
  normalizeEmail,
  wouldRemoveLastAdmin,
  type Member,
  type OrgRole,
} from './lib/roles';
import { hashToken, newToken } from './lib/tokens';

const callOpts = () => ({
  region: REGION,
  enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value(),
});

const orgId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const email = z.string().email().max(320);

async function queueInviteEmail(to: string, orgName: string, link: string, role: OrgRole) {
  // תואם לתוסף Trigger Email של Firebase (אוסף mail). בלי התוסף המייל לא נשלח,
  // והמנהל מקבל את הקישור בתשובה ויכול לשלוח אותו בעצמו.
  await db.collection('mail').add({
    to,
    message: {
      subject: `הזמנה להצטרף ל-${orgName} ב-Lawtics Studio`,
      html:
        `<div dir="rtl" style="font-family:Arial,sans-serif">` +
        `<p>הוזמנת להצטרף לארגון <b>${escapeHtml(orgName)}</b> ב-Lawtics Studio בתפקיד ${roleLabel(role)}.</p>` +
        `<p><a href="${link}">לקבלת ההזמנה</a></p>` +
        `<p>הקישור בתוקף ${INVITE_TTL_DAYS} ימים.</p></div>`,
    },
  });
}

const roleLabel = (r: OrgRole) =>
  ({ admin: 'מנהל ארגון', partner: 'שותף', editor: 'עורך', viewer: 'צופה' })[r];

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

async function createInvite(params: {
  orgId: string;
  orgName: string;
  email: string;
  role: OrgRole;
  invitedBy: string;
}, audit?: AuditEvent) {
  const token = newToken();
  const ref = db.collection(`orgs/${params.orgId}/invites`).doc();
  // ההזמנה והרישום ביומן נכתבים יחד
  const batch = db.batch();
  if (audit) auditInBatch(batch, params.orgId, audit);
  batch.set(ref, {
    email: params.email,
    role: params.role,
    orgId: params.orgId,
    orgName: params.orgName,
    status: 'pending',
    tokenHash: hashToken(token),
    invitedBy: params.invitedBy,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + INVITE_TTL_DAYS * 24 * 3600 * 1000),
  });
  await batch.commit();
  const link = `${APP_URL.value()}/invite?token=${encodeURIComponent(token)}`;
  await queueInviteEmail(params.email, params.orgName, link, params.role);
  return { inviteId: ref.id, link };
}

/**
 * יצירת ארגון חדש. מותר רק למנהל מערכת (custom claim platformAdmin).
 * אם מנהל הארגון הוא מי שיוצר אותו, הוא נוסף מיד; אחרת נשלחת אליו הזמנה.
 */
export const createOrganization = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  if (!user.platformAdmin) throw new HttpsError('permission-denied', 'רק מנהל מערכת יכול ליצור ארגון');
  const input = parse(
    z.object({
      name: z.string().trim().min(2).max(200),
      tracks: z.array(z.enum(TRACKS)).min(1),
      adminEmail: email,
    }),
    req.data,
  );
  const adminEmail = normalizeEmail(input.adminEmail);
  const orgRef = db.collection('orgs').doc();

  await db.runTransaction(async (tx) => {
    tx.set(orgRef, {
      name: input.name,
      tracks: input.tracks,
      settings: { idleTimeoutMinutes: 30, defaultTrackChanges: true },
      createdBy: user.uid,
      createdAt: FieldValue.serverTimestamp(),
    });
    if (adminEmail === user.email) {
      tx.set(db.doc(`orgs/${orgRef.id}/members/${user.uid}`), {
        role: 'admin',
        status: 'active',
        email: user.email,
        joinedAt: FieldValue.serverTimestamp(),
      });
      tx.set(
        db.doc(`users/${user.uid}`),
        { email: user.email, orgIds: FieldValue.arrayUnion(orgRef.id) },
        { merge: true },
      );
    }
    writeAudit(orgRef.id, { action: 'org.created', actorUid: user.uid, details: { name: input.name } }, tx);
  });

  let link: string | undefined;
  if (adminEmail !== user.email) {
    ({ link } = await createInvite({
      orgId: orgRef.id,
      orgName: input.name,
      email: adminEmail,
      role: 'admin',
      invitedBy: user.uid,
    }));
  }
  return { orgId: orgRef.id, inviteLink: link };
});

/** הזמנת משתמש לארגון (מנהל ארגון בלבד). */
export const inviteMember = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId, email, role: z.enum(ORG_ROLES) }), req.data);
  const me = await getMember(input.orgId, user.uid);
  if (!canManageMembers(me)) throw new HttpsError('permission-denied', 'רק מנהל ארגון יכול להזמין');

  const target = normalizeEmail(input.email);
  const existing = await db
    .collection(`orgs/${input.orgId}/members`)
    .where('email', '==', target)
    .limit(1)
    .get();
  if (!existing.empty) throw new HttpsError('already-exists', 'המשתמש כבר חבר בארגון');

  const org = await db.doc(`orgs/${input.orgId}`).get();
  const result = await createInvite({
    orgId: input.orgId,
    orgName: org.get('name'),
    email: target,
    role: input.role,
    invitedBy: user.uid,
  }, {
    action: 'member.invited',
    actorUid: user.uid,
    targetEmail: target,
    details: { role: input.role },
  });
  return result;
});

export const revokeInvite = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ orgId, inviteId: orgId }), req.data);
  if (!canManageMembers(await getMember(input.orgId, user.uid))) {
    throw new HttpsError('permission-denied', 'רק מנהל ארגון יכול לבטל הזמנה');
  }
  const ref = db.doc(`orgs/${input.orgId}/invites/${input.inviteId}`);
  // טרנזקציה: קבלה של ההזמנה באותו רגע לא תיראה כביטול
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get('status') !== 'pending') throw new HttpsError('not-found', 'ההזמנה לא נמצאה');
    tx.update(ref, { status: 'revoked', revokedBy: user.uid, revokedAt: FieldValue.serverTimestamp() });
    writeAudit(input.orgId, { action: 'invite.revoked', actorUid: user.uid, targetEmail: snap.get('email') }, tx);
  });
  return { ok: true };
});

/**
 * קבלת הזמנה. המשתמש משלים קודם אימות מייל ואימות דו-שלבי, ורק אז מצטרף לארגון,
 * כך שאין חבר ארגון בלי אימות דו-שלבי.
 */
export const acceptInvite = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(z.object({ token: z.string().min(20).max(200) }), req.data);
  const found = await db
    .collectionGroup('invites')
    .where('tokenHash', '==', hashToken(input.token))
    .limit(1)
    .get();
  if (found.empty) throw new HttpsError('not-found', 'ההזמנה לא נמצאה');
  const inviteRef = found.docs[0].ref;

  return db.runTransaction(async (tx) => {
    const invite = await tx.get(inviteRef);
    const data = invite.data()!;
    if (data.status !== 'pending') throw new HttpsError('failed-precondition', 'ההזמנה כבר נוצלה או בוטלה');
    if ((data.expiresAt as Timestamp).toMillis() < Date.now()) {
      throw new HttpsError('deadline-exceeded', 'פג תוקף ההזמנה');
    }
    if (data.email !== user.email) {
      throw new HttpsError('permission-denied', 'ההזמנה נשלחה לכתובת מייל אחרת');
    }
    const memberRef = db.doc(`orgs/${data.orgId}/members/${user.uid}`);
    const [existing, org] = await Promise.all([tx.get(memberRef), tx.get(db.doc(`orgs/${data.orgId}`))]);
    if (existing.exists) throw new HttpsError('already-exists', 'כבר חבר בארגון');
    // ארגון מושעה לא מקבל חברים חדשים
    if (org.get('status') === 'suspended') throw new HttpsError('failed-precondition', 'הארגון מושעה');

    tx.set(memberRef, {
      role: data.role,
      status: 'active',
      email: user.email,
      displayName: req.auth?.token.name ?? null,
      invitedBy: data.invitedBy,
      joinedAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      db.doc(`users/${user.uid}`),
      { email: user.email, orgIds: FieldValue.arrayUnion(data.orgId) },
      { merge: true },
    );
    tx.update(inviteRef, { status: 'accepted', acceptedBy: user.uid, acceptedAt: FieldValue.serverTimestamp() });
    writeAudit(data.orgId, { action: 'member.joined', actorUid: user.uid, details: { role: data.role } }, tx);
    return { orgId: data.orgId as string, orgName: data.orgName as string };
  });
});

/** שינוי תפקיד או השעיה של חבר ארגון (מנהל ארגון בלבד). */
export const updateMember = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const input = parse(
    z.object({
      orgId,
      uid: orgId,
      role: z.enum(ORG_ROLES).nullish(),
      status: z.enum(['active', 'suspended']).nullish(),
    }),
    req.data,
  );
  if (!canManageMembers(await getMember(input.orgId, user.uid))) {
    throw new HttpsError('permission-denied', 'רק מנהל ארגון יכול לשנות תפקידים');
  }

  return db.runTransaction(async (tx) => {
    const ref = db.doc(`orgs/${input.orgId}/members/${input.uid}`);
    // בדיקה חוזרת בתוך הטרנזקציה: השעיית ארגון שמתבצעת במקביל לא תתבטל בגלל בדיקה שעברה קודם
    const [snap, meSnap, org] = await Promise.all([
      tx.get(ref),
      tx.get(db.doc(`orgs/${input.orgId}/members/${user.uid}`)),
      tx.get(db.doc(`orgs/${input.orgId}`)),
    ]);
    if (org.get('status') === 'suspended') throw new HttpsError('failed-precondition', 'הארגון מושעה');
    if (!canManageMembers(meSnap.exists ? (meSnap.data() as Member) : null)) {
      throw new HttpsError('permission-denied', 'רק מנהל ארגון יכול לשנות תפקידים');
    }
    if (!snap.exists) throw new HttpsError('not-found', 'המשתמש לא נמצא בארגון');
    const current = snap.data()!;
    const newRole: OrgRole = input.role ?? current.role;
    const newStatus = input.status ?? current.status;

    const admins = await tx.get(
      db.collection(`orgs/${input.orgId}/members`).where('role', '==', 'admin').where('status', '==', 'active'),
    );
    if (wouldRemoveLastAdmin(admins.docs.map((d) => d.id), input.uid, newRole, newStatus)) {
      throw new HttpsError('failed-precondition', 'חייב להישאר לפחות מנהל ארגון פעיל אחד');
    }

    tx.update(ref, {
      role: newRole,
      status: newStatus,
      updatedAt: FieldValue.serverTimestamp(),
      // החלטה ידנית של מנהל הארגון גוברת על ההשעיה האוטומטית של הארגון
      ...(input.status ? { suspendedByOrg: FieldValue.delete() } : {}),
    });
    if (newRole !== current.role) {
      writeAudit(input.orgId, {
        action: 'member.roleChanged',
        actorUid: user.uid,
        targetUid: input.uid,
        details: { from: current.role, to: newRole },
      }, tx);
    }
    if (newStatus !== current.status) {
      writeAudit(input.orgId, {
        action: newStatus === 'suspended' ? 'member.suspended' : 'member.reactivated',
        actorUid: user.uid,
        targetUid: input.uid,
      }, tx);
    }
    return { ok: true };
  });
});
