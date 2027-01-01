import { getAuth } from 'firebase-admin/auth';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { LIVE, type ReviewReason } from '../billing/ledger';
import { writeAudit } from '../lib/audit';
import { db, FieldValue } from '../lib/firebase';
import { sweepGuests } from '../lib/guests';
import { parse } from '../lib/guard';
import { allowance, getTrial, isGuest, parseLimits, trialState, UNITS, type Counts, type StatsDoc } from '../lib/quotas';
import { mailReady } from '../mail/send';
import { monthKey } from '../lib/usage';
import { platformAudit, requirePlatformAdmin } from './platform';

/**
 * תעבורה ומכסות לכל משתמש (מנהל מערכת בלבד).
 * מוחזרים רק מספרים, סוגים, גדלים ותאריכים. שמות קבצים ותיקים, תוכן, תקצירים והודעות לא נקראים
 * מהמסד בכלל (select), ולכן אי אפשר לקבל אותם גם בקריאה ישירה לפונקציה.
 */
const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });
const uidSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const MAX_USERS = 1000;

const ms = (v: unknown) => (v as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null;
const counts = (c: Counts | undefined) => Object.fromEntries(UNITS.map((u) => [u, Number(c?.[u] ?? 0)])) as Record<(typeof UNITS)[number], number>;

export const adminTraffic = onCall({ ...callOpts(), memory: '512MiB' }, async (req) => {
  await requirePlatformAdmin(req);
  await sweepGuests().catch(() => undefined);
  const month = monthKey();
  const [accounts, stats, limits, usage, trial, trialOrgs, grants, subs, reviews, today] = await Promise.all([
    getAuth().listUsers(MAX_USERS),
    db.collection('userStats').orderBy('lastAt', 'desc').limit(MAX_USERS).get(),
    db.collection('userLimits').get(),
    db.collection(`usage/${month}/users`).select('costUsd', 'ocrPages').get(),
    getTrial(),
    db.collection('orgs').where('plan', '==', 'trial').select('kind').get(),
    db.collection('userGrants').get(),
    db.collection('subscriptions').where('status', 'in', LIVE).select('uid', 'status').get(),
    db.collection('payments').where('needsReview', '==', true).limit(100).get(),
    db.doc(`usage/${month}/days/${new Date().toISOString().slice(8, 10)}`).get(),
  ]);
  // מי חבר בארגון בניסיון (לא אנונימי)
  const personal = trialOrgs.docs.filter((o) => o.get('kind') !== 'guest');
  const onTrial = new Set((await Promise.all(personal.map((o) => o.ref.collection('members').select().get()))).flatMap((m) => m.docs.map((d) => d.id)));

  const statOf = new Map(stats.docs.map((d) => [d.id, d]));
  const subOf = new Map(subs.docs.map((d) => [d.get('uid') as string, d.get('status') as string]));
  const grantOf = new Map(grants.docs.map((d) => [d.id, d]));
  const limitOf = new Map(limits.docs.map((d) => [d.id, d.data()]));
  const usageOf = new Map(usage.docs.map((d) => [d.id, d]));
  const row = (uid: string, base: { email: string | null; joinedAt: number | null; lastSignIn: number | null; disabled: boolean }) => {
    const s = statOf.get(uid);
    const guest = isGuest(uid);
    const inTrial = guest || onTrial.has(uid);
    const own = parseLimits(limitOf.get(uid));
    const st = (s?.data() ?? {}) as StatsDoc;
    const bought = counts(grantOf.get(uid)?.get('granted'));
    return {
      uid,
      guest,
      trial: inTrial,
      ...base,
      channel: guest ? String(s?.get('channel') ?? '') : null,
      lastAt: Math.max(ms(s?.get('lastAt')) ?? 0, base.lastSignIn ?? 0) || null,
      messages: Number(s?.get('messages') ?? 0),
      total: counts(s?.get('total')),
      // מה שנספר מול המכסה של החודש הנוכחי
      used: counts(Object.fromEntries(UNITS.map((u) => [u, allowance(u, inTrial, trial, own, st, month, bought).used]))),
      costUsd: Number(usageOf.get(uid)?.get('costUsd') ?? 0),
      ocrPages: Number(usageOf.get(uid)?.get('ocrPages') ?? 0),
      limits: own,
      // מה שנקנה ועוד לא נוצל בחודשים קודמים
      granted: counts(Object.fromEntries(UNITS.map((u) => [u, Math.max(0, bought[u] - trialState(u, st, month, own[u] ?? trial[u], bought[u]).base)]))),
      paid: grantOf.get(uid)?.get('paid') === true,
      subscription: subOf.get(uid) ?? null,
    };
  };
  const users = [
    ...accounts.users.map((u) =>
      row(u.uid, {
        email: u.email ?? null,
        joinedAt: Date.parse(u.metadata.creationTime) || null,
        lastSignIn: u.metadata.lastSignInTime ? Date.parse(u.metadata.lastSignInTime) : null,
        disabled: u.disabled,
      }),
    ),
    ...stats.docs.filter((d) => isGuest(d.id) && d.get('claimed') !== true).map((d) => row(d.id, { email: null, joinedAt: null, lastSignIn: null, disabled: false })),
  ].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  // בלי מייל אי אפשר לפתוח חשבון דרך הבוט, ולכן המסך מתריע
  return { month, trial, trialTodayUsd: Number(today.get('trialUsd') ?? 0), users, mailReady: await mailReady(), review: reviews.docs.map((d) => ({
    id: d.id,
    uid: String(d.get('uid')),
    amountIls: Number(d.get('amountIls')),
    reasons: (d.get('review') ?? []) as ReviewReason[],
    at: ms(d.get('createdAt')),
  })), truncated: !!accounts.pageToken || stats.size === MAX_USERS };
});

const EVENTS = 200;

/** מה משתמש אחד עשה: פעולות ותאריכים, והקבצים שהעלה לפי סוג וגודל בלבד */
export const adminUserTraffic = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  const { uid } = parse(z.object({ uid: uidSchema }), req.data);
  const [audit, docs] = await Promise.all([
    db.collectionGroup('audit').where('actorUid', '==', uid).orderBy('at', 'desc').limit(EVENTS).select('action', 'at', 'details.reason').get(),
    db
      .collectionGroup('documents')
      .where('uploadedBy', '==', uid)
      .orderBy('uploadedAt', 'desc')
      .limit(EVENTS * 3)
      .select('contentType', 'size', 'uploadedAt', 'pageCount', 'status', 'copiedFrom')
      .get(),
  ]);
  return {
    events: audit.docs.map((d) => {
      const action = String(d.get('action') ?? '');
      // סיבה טכנית שהשרת כתב, רק בפעולות שנכשלו
      const reason = action.endsWith('.failed') ? String(d.get('details.reason') ?? '') : '';
      return { action, at: ms(d.get('at')), ...(reason ? { reason } : {}) };
    }),
    // עותק מתיק אחר הוא לא קובץ שהועלה
    files: docs.docs.filter((d) => !d.get('copiedFrom')).slice(0, EVENTS).map((d) => ({
      type: String(d.get('contentType') ?? ''),
      size: Number(d.get('size') ?? 0),
      pages: Number(d.get('pageCount') ?? 0) || null,
      status: String(d.get('status') ?? ''),
      at: ms(d.get('uploadedAt')),
    })),
  };
});

const amount = z.number().int().min(0).max(100_000).nullable();

/** מכסה אישית. null = ברירת המחדל. */
export const adminSetUserLimits = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const { uid, ...limits } = parse(
    z.object({ uid: uidSchema, drafts: amount, edits: amount, documents: amount, monthlyUsd: z.number().min(0).max(100_000).nullable(), blocked: z.boolean() }),
    req.data,
  );
  if (uid === admin.uid && limits.blocked) throw new HttpsError('failed-precondition', 'אי אפשר להשהות את עצמך');
  await db.runTransaction(async (tx) => {
    tx.set(db.doc(`userLimits/${uid}`), { ...limits, updatedAt: FieldValue.serverTimestamp(), updatedBy: admin.uid });
    platformAudit({ action: 'user.limits.updated', actorUid: admin.uid, targetUid: uid, ...limits }, tx);
  });
  return { ok: true };
});

/** סיום הניסיון של משתמש רשום: הארגונים שלו הופכים לרגילים, בלי מכסת ניסיון */
export const adminEndTrial = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const { uid } = parse(z.object({ uid: uidSchema }), req.data);
  if (isGuest(uid)) throw new HttpsError('failed-precondition', 'משתמש אנונימי צריך קודם לפתוח חשבון. אפשר להגדיל לו את המכסה.');
  await db.runTransaction(async (tx) => {
    if (!(await tx.get(db.collection('subscriptions').where('uid', '==', uid).where('status', 'in', LIVE))).empty) {
      throw new HttpsError('failed-precondition', 'למשתמש יש מנוי בתשלום. קודם מבטלים אותו, כדי שלא ימשיך להיות מחויב.');
    }
    const ids = ((await tx.get(db.doc(`users/${uid}`))).get('orgIds') ?? []) as string[];
    const orgs = await Promise.all(ids.map((o) => tx.get(db.doc(`orgs/${o}`))));
    const trials = orgs.filter((o) => o.get('plan') === 'trial');
    if (!trials.length) throw new HttpsError('failed-precondition', 'המשתמש לא בתקופת ניסיון');
    for (const o of trials) {
      tx.update(o.ref, { plan: FieldValue.delete() });
      writeAudit(o.id, { action: 'org.updated', actorUid: admin.uid, targetUid: uid, details: { plan: 'regular' } }, tx);
    }
    tx.set(db.doc(`userStats/${uid}`), { trialOnly: false }, { merge: true });
    platformAudit({ action: 'user.trial.ended', actorUid: admin.uid, targetUid: uid }, tx);
  });
  return { ok: true };
});

/** ברירות המחדל של הניסיון החינמי */
export const adminSetTrial = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const n = z.number().int().min(0).max(1000);
  const usd = z.number().min(0).max(10_000);
  const input = parse(z.object({ enabled: z.boolean(), drafts: n, edits: n, documents: n, userUsd: usd, paidUserUsd: usd, dailyUsd: usd }), req.data);
  await db.runTransaction(async (tx) => {
    tx.set(db.doc('platformSettings/trial'), { ...input, updatedAt: FieldValue.serverTimestamp(), updatedBy: admin.uid });
    platformAudit({ action: 'trial.updated', actorUid: admin.uid, ...input }, tx);
  });
  return { ok: true };
});
