import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { writeAudit } from '../lib/audit';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { parse, requireUser, type AuthedUser } from '../lib/guard';
import { ORG_ROLES, TRACKS } from '../lib/roles';

/**
 * ניהול המערכת (מנהל מערכת בלבד, claim platformAdmin).
 * חומות סיניות גם כאן: רק מטא-נתונים ומספרים, אף פעם לא תוכן של תיקים או מסמכים.
 */
const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/**
 * מנהל מערכת: ה-claim בטוקן לא מספיק, כי טוקן שהונפק לפני ביטול ההרשאה או חסימה תקף עד שעה.
 * לכן בודקים את החשבון עצמו בכל קריאה: לא חסום, ה-claim עדיין קיים, והטוקן הונפק אחרי ביטול החיבורים האחרון.
 */
export async function requirePlatformAdmin(req: Parameters<typeof requireUser>[0]): Promise<AuthedUser> {
  const user = requireUser(req);
  if (!user.platformAdmin) throw new HttpsError('permission-denied', 'רק מנהל מערכת');
  const record = await getAuth().getUser(user.uid);
  const authTime = Number(req.auth?.token.auth_time ?? 0) * 1000;
  const validAfter = record.tokensValidAfterTime ? Date.parse(record.tokensValidAfterTime) : 0;
  if (record.disabled || record.customClaims?.platformAdmin !== true || authTime < validAfter - 1000) {
    throw new HttpsError('permission-denied', 'רק מנהל מערכת');
  }
  return user;
}

/** יומן פעולות של מנהלי המערכת (נפרד מיומני הארגונים) */
export function platformAudit(event: Record<string, unknown>, tx?: FirebaseFirestore.Transaction) {
  const ref = db.collection('platformAudit').doc();
  const data = { ...event, at: FieldValue.serverTimestamp() };
  return tx ? tx.set(ref, data) : ref.set(data);
}

const USAGE_ACTIONS = ['document.uploaded', 'draft.requested', 'edit.requested'] as const;
const USAGE_DAYS = 30;

async function orgUsage(orgId: string) {
  const since = Timestamp.fromMillis(Date.now() - USAGE_DAYS * 86_400_000);
  const audit = db.collection(`orgs/${orgId}/audit`);
  const counts = await Promise.all(
    USAGE_ACTIONS.map((a) => audit.where('action', '==', a).where('at', '>=', since).count().get()),
  );
  return Object.fromEntries(USAGE_ACTIONS.map((a, i) => [a, counts[i].data().count]));
}

export const adminListOrgs = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  const orgs = await db.collection('orgs').orderBy('createdAt', 'desc').limit(500).get();
  const rows = await Promise.all(
    orgs.docs.map(async (o) => {
      const [members, cases, usage] = await Promise.all([
        o.ref.collection('members').count().get(),
        o.ref.collection('cases').count().get(),
        orgUsage(o.id),
      ]);
      return {
        id: o.id,
        name: String(o.get('name') ?? ''),
        tracks: o.get('tracks') ?? [],
        status: o.get('status') === 'suspended' ? 'suspended' : 'active',
        createdAt: o.get('createdAt')?.toMillis?.() ?? null,
        members: members.data().count,
        cases: cases.data().count,
        usage,
      };
    }),
  );
  return { orgs: rows, usageDays: USAGE_DAYS };
});

export const adminGetOrg = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  const { orgId } = parse(z.object({ orgId: id }), req.data);
  const org = await db.doc(`orgs/${orgId}`).get();
  if (!org.exists || org.get('kind') === 'guest') throw new HttpsError('not-found', 'הארגון לא נמצא');
  const [members, invites, cases, usage] = await Promise.all([
    org.ref.collection('members').get(),
    org.ref.collection('invites').where('status', '==', 'pending').get(),
    org.ref.collection('cases').count().get(),
    orgUsage(orgId),
  ]);
  return {
    id: org.id,
    name: String(org.get('name') ?? ''),
    tracks: org.get('tracks') ?? [],
    status: org.get('status') === 'suspended' ? 'suspended' : 'active',
    createdAt: org.get('createdAt')?.toMillis?.() ?? null,
    monthlyBudgetUsd: typeof org.get('monthlyBudgetUsd') === 'number' ? org.get('monthlyBudgetUsd') : null,
    cases: cases.data().count,
    usage,
    members: members.docs.map((m) => ({
      uid: m.id,
      email: String(m.get('email') ?? ''),
      displayName: m.get('displayName') ?? null,
      role: m.get('role'),
      status: m.get('status'),
    })),
    invites: invites.docs.map((i) => ({
      id: i.id,
      email: String(i.get('email') ?? ''),
      role: i.get('role'),
      expiresAt: i.get('expiresAt')?.toMillis?.() ?? null,
    })),
  };
});

/** שינוי שם, נתיבים או השעיה של ארגון. השעיה משעה את כל החברים הפעילים, וההחזרה מחזירה רק אותם. */
export const adminUpdateOrg = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const input = parse(
    z.object({
      orgId: id,
      name: z.string().trim().min(2).max(200).optional(),
      tracks: z.array(z.enum(TRACKS)).min(1).optional(),
      status: z.enum(['active', 'suspended']).optional(),
      // תקרת עלות חודשית בדולרים; null = ברירת המחדל של המערכת
      monthlyBudgetUsd: z.number().min(0).max(1_000_000).nullable().optional(),
    }),
    req.data,
  );
  const orgRef = db.doc(`orgs/${input.orgId}`);
  await db.runTransaction(async (tx) => {
    const org = await tx.get(orgRef);
    if (!org.exists || org.get('kind') === 'guest') throw new HttpsError('not-found', 'הארגון לא נמצא');
    const current = org.get('status') === 'suspended' ? 'suspended' : 'active';
    const changeStatus = input.status && input.status !== current;
    const members = changeStatus ? await tx.get(orgRef.collection('members')) : null;
    if (members && members.size > 450) throw new HttpsError('failed-precondition', 'ארגון גדול מדי להשעיה בפעולה אחת');

    const update: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
    if (input.name) update.name = input.name;
    if (input.tracks) update.tracks = input.tracks;
    if (changeStatus) update.status = input.status;
    if (input.monthlyBudgetUsd !== undefined) {
      update.monthlyBudgetUsd = input.monthlyBudgetUsd && input.monthlyBudgetUsd > 0 ? input.monthlyBudgetUsd : FieldValue.delete();
    }
    tx.update(orgRef, update);

    for (const m of members?.docs ?? []) {
      if (input.status === 'suspended' && m.get('status') === 'active') {
        tx.update(m.ref, { status: 'suspended', suspendedByOrg: true });
      } else if (input.status === 'active' && m.get('suspendedByOrg') === true) {
        tx.update(m.ref, { status: 'active', suspendedByOrg: FieldValue.delete() });
      }
    }
    const details = {
      name: input.name,
      tracks: input.tracks,
      status: changeStatus ? input.status : undefined,
      monthlyBudgetUsd: input.monthlyBudgetUsd,
    };
    writeAudit(input.orgId, { action: 'org.updated', actorUid: user.uid, details: JSON.parse(JSON.stringify(details)) }, tx);
    platformAudit({ action: 'org.updated', actorUid: user.uid, orgId: input.orgId, ...JSON.parse(JSON.stringify(details)) }, tx);
  });
  return { ok: true };
});

/** שינוי תפקיד של חבר בארגון על ידי מנהל המערכת (למשל מינוי מנהל ארגון חדש כשהקודם עזב) */
export const adminSetMemberRole = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const input = parse(z.object({ orgId: id, uid: id, role: z.enum(ORG_ROLES) }), req.data);
  const ref = db.doc(`orgs/${input.orgId}/members/${input.uid}`);
  await db.runTransaction(async (tx) => {
    const [m, admins, org] = await Promise.all([
      tx.get(ref),
      tx.get(db.collection(`orgs/${input.orgId}/members`).where('role', '==', 'admin')),
      tx.get(db.doc(`orgs/${input.orgId}`)),
    ]);
    if (!m.exists || org.get('kind') === 'guest') throw new HttpsError('not-found', 'המשתמש אינו חבר בארגון');
    // מנהל שהושעה רק בגלל השעיית הארגון ייחזר לפעילות, ולכן נספר
    const live = admins.docs.filter((d) => d.get('status') === 'active' || d.get('suspendedByOrg') === true);
    if (m.get('role') === 'admin' && input.role !== 'admin' && live.every((d) => d.id === input.uid)) {
      throw new HttpsError('failed-precondition', 'חייב להישאר מנהל ארגון פעיל אחד לפחות');
    }
    tx.update(ref, { role: input.role });
    writeAudit(input.orgId, { action: 'member.roleChanged', actorUid: user.uid, targetUid: input.uid, details: { role: input.role, byPlatform: true } }, tx);
    platformAudit({ action: 'member.roleChanged', actorUid: user.uid, orgId: input.orgId, targetUid: input.uid, role: input.role }, tx);
  });
  return { ok: true };
});

/** חיפוש משתמש לפי מייל: פרטי החשבון והארגונים שהוא חבר בהם */
export const adminFindUser = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  const { email } = parse(z.object({ email: z.string().trim().toLowerCase().email().max(320) }), req.data);
  let u;
  try {
    u = await getAuth().getUserByEmail(email);
  } catch {
    return { user: null };
  }
  const profile = await db.doc(`users/${u.uid}`).get();
  const orgIds: string[] = (profile.get('orgIds') ?? []).filter((x: unknown) => typeof x === 'string').slice(0, 50);
  const memberships = (
    await Promise.all(
      orgIds.map(async (orgId) => {
        const [org, m] = await Promise.all([db.doc(`orgs/${orgId}`).get(), db.doc(`orgs/${orgId}/members/${u.uid}`).get()]);
        return m.exists ? { orgId, orgName: String(org.get('name') ?? ''), role: m.get('role'), status: m.get('status') } : null;
      }),
    )
  ).filter(Boolean);
  return {
    user: {
      uid: u.uid,
      email: u.email ?? email,
      displayName: u.displayName ?? null,
      disabled: u.disabled,
      emailVerified: u.emailVerified,
      mfaFactors: (u.multiFactor?.enrolledFactors ?? []).map((f) => ({ factorId: f.factorId, enrolled: f.enrollmentTime ?? null })),
      platformAdmin: u.customClaims?.platformAdmin === true,
      createdAt: u.metadata.creationTime ?? null,
      lastSignIn: u.metadata.lastSignInTime ?? null,
      memberships,
    },
  };
});

/** פעולות על חשבון: חסימה, איפוס אימות דו-שלבי, הרשאת מנהל מערכת */
export const adminUpdateUser = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const input = parse(
    z.object({
      uid: id,
      disabled: z.boolean().optional(),
      resetMfa: z.literal(true).optional(),
      platformAdmin: z.boolean().optional(),
    }),
    req.data,
  );
  if (input.uid === user.uid && (input.disabled === true || input.platformAdmin === false || input.resetMfa)) {
    throw new HttpsError('failed-precondition', 'אי אפשר לבצע את הפעולה הזו על החשבון שלך');
  }
  const auth = getAuth();
  const target = await auth.getUser(input.uid).catch(() => null);
  if (!target) throw new HttpsError('not-found', 'המשתמש לא נמצא');
  // חסימה או איפוס של מנהל מערכת אחר רק אחרי שההרשאה שלו הוסרה (פעולה נפרדת ומתועדת)
  if (target.customClaims?.platformAdmin === true && (input.disabled === true || input.resetMfa)) {
    throw new HttpsError('failed-precondition', 'יש להסיר קודם את הרשאת מנהל המערכת של המשתמש');
  }

  // היומן נכתב לפני הפעולה, כך שגם פעולה שנכשלה באמצע מתועדת
  const log = db.collection('platformAudit').doc();
  await log.set({
    action: 'user.updated',
    actorUid: user.uid,
    targetUid: input.uid,
    ...JSON.parse(JSON.stringify({ disabled: input.disabled, resetMfa: input.resetMfa, platformAdmin: input.platformAdmin })),
    status: 'started',
    at: FieldValue.serverTimestamp(),
  });

  if (input.disabled !== undefined) await auth.updateUser(input.uid, { disabled: input.disabled });
  if (input.resetMfa) await auth.updateUser(input.uid, { multiFactor: { enrolledFactors: null } });
  if (input.platformAdmin !== undefined) {
    const fresh = await auth.getUser(input.uid);
    await auth.setCustomUserClaims(input.uid, { ...(fresh.customClaims ?? {}), platformAdmin: input.platformAdmin });
  }
  // חסימה, איפוס או שינוי הרשאה מנתקים את כל החיבורים הקיימים
  if (input.disabled || input.resetMfa || input.platformAdmin !== undefined) await auth.revokeRefreshTokens(input.uid);
  await log.update({ status: 'done', doneAt: FieldValue.serverTimestamp() });
  return { ok: true };
});
