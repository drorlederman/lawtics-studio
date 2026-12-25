import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { z } from 'zod';
import { platformAudit, requirePlatformAdmin } from '../admin/platform';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { parse, requireUser } from '../lib/guard';
import { requireQuota } from '../lib/quota';
import { checkLeft, getUserLimits } from '../lib/quotas';
import { applyEvent, cancelAll, LIVE, liveSubscriptions, type Sale } from './ledger';
import { getPlans } from './plans';
import { provider } from './provider';

const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });
const ms = (v: unknown) => (v as { toMillis?: () => number } | undefined)?.toMillis?.() ?? null;

/** המרחב האישי בניסיון. רק למי שיש לו אחד יש מה לקנות; משרדים רגילים לא משלמים כאן. */
async function trialOrg(uid: string): Promise<string | null> {
  const ids = ((await db.doc(`users/${uid}`).get()).get('orgIds') ?? []) as string[];
  if (!ids.length) return null;
  const orgs = await db.getAll(...ids.map((o) => db.doc(`orgs/${o}`)));
  return orgs.find((o) => o.get('plan') === 'trial')?.id ?? null;
}

export const billingStatus = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const [org, plans, subs, payments] = await Promise.all([
    trialOrg(user.uid),
    getPlans(),
    db.collection('subscriptions').where('uid', '==', user.uid).get(),
    db.collection('payments').where('uid', '==', user.uid).orderBy('createdAt', 'desc').limit(30).get(),
  ]);
  // מנוי שעוד מחויב קודם לכזה שבוטל
  const rank = (d: FirebaseFirestore.DocumentSnapshot) => (LIVE.includes(d.get('status')) ? 1e15 : 0) + (ms(d.get('createdAt')) ?? 0);
  const sub = subs.docs.sort((a, b) => rank(b) - rank(a))[0];
  return {
    open: !!provider(),
    eligible: !!org,
    plans: provider() && org ? plans.filter((p) => p.priceIls !== null) : [],
    left: org ? await checkLeft(org, user.uid) : null,
    subscription: sub ? { name: String(sub.get('plan.name')), priceIls: Number(sub.get('amountIls')), status: String(sub.get('status')) } : null,
    payments: payments.docs.map((d) => ({ name: String(d.get('plan.name')), amountIls: Number(d.get('amountIls')), status: String(d.get('status')), at: ms(d.get('createdAt')) })),
  };
});

/** פותח תשלום ומחזיר את כתובת הדף של הספק. המחיר נקבע בשרת. */
export const startCheckout = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const { planId } = parse(z.object({ planId: z.enum(['pack', 'monthly']) }), req.data);
  const pay = provider();
  if (!pay) throw new HttpsError('failed-precondition', 'התשלום באתר עוד לא נפתח');
  await requireQuota(user.uid, 'checkout');
  const [org, plans, live, limits] = await Promise.all([trialOrg(user.uid), getPlans(), liveSubscriptions(user.uid), getUserLimits(user.uid)]);
  if (!org) throw new HttpsError('failed-precondition', 'אין צורך בתשלום בחשבון הזה');
  if (limits.blocked) throw new HttpsError('failed-precondition', 'השימוש שלך הושהה. אפשר לפנות ל-info@lawtics.co.il');
  const plan = plans.find((p) => p.id === planId)!;
  if (plan.priceIls === null) throw new HttpsError('failed-precondition', 'התוכנית הזו לא נמכרת כרגע');
  if (plan.id === 'monthly' && live.length) {
    throw new HttpsError('failed-precondition', 'כבר יש לך מנוי. כדי להחליף אותו, מבטלים אותו קודם.');
  }
  const ref = db.collection('checkouts').doc();
  const record: Sale = { uid: user.uid, plan, amountIls: plan.priceIls };
  await ref.set({ ...record, createdAt: FieldValue.serverTimestamp() });
  const url = await pay.checkout({ paymentId: ref.id, name: plan.name, amountIls: plan.priceIls, email: user.email, monthly: plan.id === 'monthly' });
  return { url };
});

export const cancelSubscription = onCall(callOpts(), async (req) => {
  await cancelAll(requireUser(req).uid);
  return { ok: true };
});

/** ביטול בשם המשתמש: כשחוסמים אותו, או כשהוא פונה לתמיכה */
export const adminCancelSubscription = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const { uid } = parse(z.object({ uid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }), req.data);
  await cancelAll(uid);
  await platformAudit({ action: 'subscription.canceled', actorUid: admin.uid, targetUid: uid });
  return { ok: true };
});

/** חיוב חריג שמנהל המערכת טיפל בו (למשל החזיר את הכסף אצל הספק) */
export const adminResolvePayment = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const { id } = parse(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/) }), req.data);
  await db.runTransaction(async (tx) => {
    const p = await tx.get(db.doc(`payments/${id}`));
    if (p.get('needsReview') !== true) throw new HttpsError('not-found', 'החיוב לא נמצא');
    tx.update(p.ref, { needsReview: false });
    platformAudit({ action: 'payment.reviewed', actorUid: admin.uid, targetUid: p.get('uid'), payment: id }, tx);
  });
  return { ok: true };
});

/** הודעות מספק הסליקה. תקלה מחזירה 500, כדי שהספק ישלח שוב. */
export const paymentWebhook = onRequest({ region: REGION, invoker: 'public', maxInstances: 5 }, async (req, res) => {
  const pay = provider();
  if (!pay || req.method !== 'POST') {
    res.status(404).end();
    return;
  }
  try {
    const event = await pay.parse(req);
    if (event) await applyEvent(event);
    res.status(event ? 200 : 403).end();
  } catch (err) {
    logger.error('payment webhook failed', { err: String(err).slice(0, 300) });
    res.status(500).end();
  }
});

const count = z.number().int().min(0).max(10_000);
const planInput = z.object({ name: z.string().trim().min(2).max(60), priceIls: z.number().min(1).max(100_000).multipleOf(0.01).nullable(), drafts: count, edits: count, documents: count });

export const adminGetPlans = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  return { open: !!provider(), plans: await getPlans() };
});

export const adminSetPlans = onCall(callOpts(), async (req) => {
  const admin = await requirePlatformAdmin(req);
  const input = parse(z.object({ pack: planInput, monthly: planInput }), req.data);
  await db.runTransaction(async (tx) => {
    tx.set(db.doc('platformSettings/plans'), { ...input, updatedAt: FieldValue.serverTimestamp(), updatedBy: admin.uid });
    platformAudit({ action: 'plans.updated', actorUid: admin.uid, ...input }, tx);
  });
  return { ok: true };
});
