import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { APP_URL, ENFORCE_APP_CHECK, INVITE_TTL_DAYS, REGION, isEmulator } from './config';
import { auditInBatch, writeAudit, type AuditEvent } from './lib/audit';
import { db, FieldValue, Timestamp } from './lib/firebase';
import { getMember, parse, requireUser } from './lib/guard';
import { prepareClaim } from './lib/guests';
import { sendText } from './channels/telegram';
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

async function queueInviteEmail(to: string, orgName: string, link: string, role: OrgRole, invitePath: string) {
  // נשלח מהתור בפונקציה onMailQueued. בלי הגדרת SMTP המנהל מקבל את הקישור בתשובה ושולח בעצמו.
  const org = escapeHtml(orgName);
  const href = escapeHtml(link);
  await db.collection('mail').add({
    to,
    invitePath,
    createdAt: FieldValue.serverTimestamp(),
    expireAt: Timestamp.fromMillis(Date.now() + 30 * 24 * 3600 * 1000),
    message: {
      subject: `הזמנה להצטרף ל-${orgName} ב-Lawtics Studio`,
      text: `הוזמנת להצטרף לארגון ${orgName} ב-Lawtics Studio בתפקיד ${roleLabel(role)}.\n\nלקבלת ההזמנה: ${link}\n\nהקישור בתוקף ${INVITE_TTL_DAYS} ימים. אם לא ציפית להזמנה הזו, אפשר להתעלם מהמייל.`,
      html:
        `<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;background:#f8fafc;padding:24px;color:#0f172a">` +
        `<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;border-top:4px solid #f59e0b">` +
        `<div style="font-size:20px;font-weight:700;color:#1e3a8a;margin-bottom:16px">Lawtics Studio</div>` +
        `<p style="font-size:16px;line-height:1.6;margin:0 0 12px">הוזמנת להצטרף לארגון <b>${org}</b> בתפקיד ${roleLabel(role)}.</p>` +
        `<p style="margin:24px 0"><a href="${href}" style="background:#1e3a8a;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;display:inline-block">לקבלת ההזמנה</a></p>` +
        `<p style="font-size:13px;color:#64748b;line-height:1.6;margin:0">הקישור בתוקף ${INVITE_TTL_DAYS} ימים ומיועד לך בלבד. ההרשמה כוללת אימות מייל ואימות דו-שלבי.<br>אם לא ציפית להזמנה הזו, אפשר להתעלם מהמייל.</p>` +
        `</div></div>`,
    },
  });
}

const roleLabel = (r: OrgRole) =>
  ({ admin: 'מנהל ארגון', partner: 'שותף', editor: 'עורך', viewer: 'צופה' })[r];

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type InviteParams = Parameters<typeof createInvite>[0];

/** רשומת הזמנה וקישור. נשמר רק ה-hash של הטוקן. */
export function newInvite(params: InviteParams, emailStatus: 'queued' | 'not-configured') {
  const token = newToken();
  return {
    ref: db.collection(`orgs/${params.orgId}/invites`).doc(),
    data: {
      email: params.email,
      role: params.role,
      orgId: params.orgId,
      orgName: params.orgName,
      status: 'pending',
      emailStatus,
      tokenHash: hashToken(token),
      invitedBy: params.invitedBy,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: Timestamp.fromMillis(Date.now() + INVITE_TTL_DAYS * 24 * 3600 * 1000),
    },
    link: `${APP_URL.value()}/invite?token=${encodeURIComponent(token)}`,
  };
}

async function createInvite(params: {
  orgId: string;
  orgName: string;
  email: string;
  role: OrgRole;
  invitedBy: string;
}, audit?: AuditEvent) {
  const { ref, data, link } = newInvite(params, 'queued');
  // ההזמנה והרישום ביומן נכתבים יחד
  const batch = db.batch();
  if (audit) auditInBatch(batch, params.orgId, audit);
  batch.set(ref, data);
  await batch.commit();
  await queueInviteEmail(params.email, params.orgName, link, params.role, ref.path);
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
  // כל מוזמן נרשם עם ניסיון חינמי משלו, ולכן ארגון בניסיון לא מזמין
  if (org.get('plan') === 'trial') throw new HttpsError('failed-precondition', 'אי אפשר להזמין משתמשים בתקופת הניסיון');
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

  let guestChat = '';
  const result = await db.runTransaction(async (tx) => {
    guestChat = '';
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
    if (!org.exists) throw new HttpsError('not-found', 'ההזמנה לא נמצאה');
    if (existing.exists) throw new HttpsError('already-exists', 'כבר חבר בארגון');
    // ארגון מושעה לא מקבל חברים חדשים
    if (org.get('status') === 'suspended') throw new HttpsError('failed-precondition', 'הארגון מושעה');

    // מרחב שנפתח בבוט בלי הרשמה: התיקים עוברים למי שנרשם
    if (org.get('plan') === 'trial' && org.get('kind') !== 'guest') throw new HttpsError('failed-precondition', 'הארגון בתקופת ניסיון ולא מקבל משתמשים');
    const claimGuest = org.get('kind') === 'guest' ? await prepareClaim(tx, org, user.uid) : null;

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
    if (claimGuest) {
      claimGuest();
      guestChat = String(org.get('guestLink') ?? '').replace(/^telegram-/, '');
    } else tx.set(db.doc(`userStats/${user.uid}`), { trialOnly: false }, { merge: true });
    return { orgId: data.orgId as string, orgName: data.orgName as string, fromBot: !!claimGuest };
  });
  // הודעה בצ'אט שממנו המסמכים עברו; כשל בשליחה לא מבטל את ההצטרפות
  if (guestChat) {
    await sendText(guestChat, `המסמכים שלך עברו לחשבון באתר. כדי להמשיך לעבוד עליהם מכאן, מחברים את הטלגרם בדף הזה: ${APP_URL.value()}/messaging`).catch(() => undefined);
  }
  return result;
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
