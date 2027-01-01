import { HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { UNITS, type Counts } from '../lib/quotas';
import type { Plan } from './plans';
import { provider, type PaymentEvent } from './provider';

/**
 * רישום תשלומים והיתרה שהם מוסיפים.
 *   checkouts/{id}         תשלום שנפתח, עם העתק של התוכנית כפי שנמכרה (שינוי מחיר לא משנה מה שכבר נפתח)
 *   payments/{chargeId}    כל חיוב שהספק הודיע עליו. מזהה החיוב הוא שם הרשומה, ולכן הודעה כפולה לא נספרת פעמיים
 *   subscriptions/{ref}    כל מנוי אצל הספק, רשומה לכל אחד. כך גם מנוי כפול או חריג תמיד ניתן לביטול
 *   userGrants/{uid}       סך מה שנקנה. נוסף על המכסה החודשית של הניסיון, ומה שלא נוצל נשמר גם בחודש הבא
 */
export interface Sale {
  uid: string;
  plan: Plan;
  amountIls: number;
}

/** למה מנהל המערכת צריך לבדוק את החיוב, ואולי להחזיר אותו */
export type ReviewReason = 'amount' | 'reused' | 'canceled' | 'double' | 'not-eligible';

/** מנוי שהספק עדיין עשוי לחייב */
export const LIVE = ['active', 'failed'];
/** חודש ועוד כמה ימי חסד, כי החיוב החוזר לא תמיד יוצא באותה שעה */
const PERIOD_MS = 34 * 86_400_000;

const safeId = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200);
const paymentRef = (chargeId: string) => db.doc(`payments/${safeId(chargeId)}`);
const subscriptionDoc = (ref: string) => db.doc(`subscriptions/${safeId(ref)}`);

export function addPlan(current: Counts, plan: Counts, sign: 1 | -1): Counts {
  return Object.fromEntries(UNITS.map((u) => [u, Math.max(0, (current[u] ?? 0) + sign * (plan[u] ?? 0))]));
}

/** מחיל הודעה מהספק. זורק כשחסר מידע שעוד אמור להגיע, כדי שהספק ישלח שוב. */
export async function applyEvent(e: PaymentEvent): Promise<void> {
  if (e.kind === 'paid' || e.kind === 'renewed') return charge(e);
  if (e.kind === 'refunded') return refund(e.chargeId);
  await db.runTransaction(async (tx) => {
    const s = await tx.get(subscriptionDoc(e.subscriptionRef));
    if (!s.exists) throw new Error('unknown subscription');
    if (s.get('status') === 'active') tx.update(s.ref, { status: 'failed' });
  });
}

async function charge(e: Extract<PaymentEvent, { kind: 'paid' | 'renewed' }>): Promise<void> {
  await db.runTransaction(async (tx) => {
    const source = await tx.get(e.kind === 'paid' ? db.doc(`checkouts/${safeId(e.paymentId)}`) : subscriptionDoc(e.subscriptionRef));
    if (!source.exists) throw new Error('charge without a known sale');
    const { uid, plan, amountIls } = source.data() as Sale;
    const monthly = plan.id === 'monthly';
    if (monthly && !e.subscriptionRef) throw new Error('monthly charge without a subscription');
    const ref = paymentRef(e.chargeId);
    const [done, grants, user, live] = await Promise.all([
      tx.get(ref),
      tx.get(db.doc(`userGrants/${uid}`)),
      tx.get(db.doc(`users/${uid}`)),
      tx.get(db.collection('subscriptions').where('uid', '==', uid).where('status', 'in', LIVE)),
    ]);
    if (done.get('uid')) return;
    const orgs = await Promise.all(((user.get('orgIds') ?? []) as string[]).map((o) => tx.get(db.doc(`orgs/${o}`))));

    // הלקוח שילם, ולכן מקבל את היתרה גם כשהחיוב חריג, חוץ מסכום שגוי. חיוב חריג מסומן לבדיקה.
    const review: ReviewReason[] = [];
    if (e.amountIls !== amountIls) review.push('amount');
    if (e.kind === 'paid' && source.get('chargeId')) review.push('reused');
    if (e.kind === 'paid' && monthly && !live.empty) review.push('double');
    if (e.kind === 'renewed' && source.get('status') === 'canceled') review.push('canceled');
    if (!orgs.some((o) => o.get('plan') === 'trial')) review.push('not-eligible');
    // ההחזר יכול להגיע לפני הודעת החיוב
    const refunded = done.get('status') === 'refunded';
    const credited = !refunded && !review.includes('amount');
    if (review.length) logger.error('charge needs review', { payment: ref.id, review });

    tx.set(ref, {
      uid,
      plan,
      amountIls: e.amountIls,
      status: refunded ? 'refunded' : 'paid',
      credited,
      createdAt: FieldValue.serverTimestamp(),
      ...(e.subscriptionRef ? { subscriptionRef: e.subscriptionRef } : {}),
      ...(review.length && !refunded ? { needsReview: true, review } : {}),
    });
    if (e.kind === 'paid') tx.update(source.ref, { chargeId: e.chargeId });
    if (monthly) {
      const until = Timestamp.fromMillis(Date.now() + PERIOD_MS);
      if (e.kind === 'paid') {
        tx.set(subscriptionDoc(e.subscriptionRef!), { ref: e.subscriptionRef, uid, plan, amountIls, status: 'active', until, createdAt: FieldValue.serverTimestamp() });
      } else if (source.get('status') !== 'canceled') tx.update(source.ref, { status: 'active', until });
    }
    if (credited) credit(tx, grants, plan, 1);
  });
}

async function refund(chargeId: string): Promise<void> {
  await db.runTransaction(async (tx) => {
    const p = await tx.get(paymentRef(chargeId));
    if (p.get('status') === 'refunded') return;
    const mark = { status: 'refunded', credited: false, needsReview: false, refundedAt: FieldValue.serverTimestamp() };
    if (p.get('credited') !== true) {
      tx.set(p.ref, mark, { merge: true });
      return;
    }
    const pay = p.data() as Sale;
    const grants = await tx.get(db.doc(`userGrants/${pay.uid}`));
    tx.update(p.ref, mark);
    credit(tx, grants, pay.plan, -1);
  });
}

function credit(tx: FirebaseFirestore.Transaction, grants: FirebaseFirestore.DocumentSnapshot, plan: Plan, sign: 1 | -1) {
  const payments = Math.max(0, Number(grants.get('payments') ?? 0) + sign);
  // paid קובע את תקרת העלות. אחרי שהכול הוחזר חוזרים לתקרה של הניסיון.
  tx.set(grants.ref, { granted: addPlan(grants.get('granted') ?? {}, plan, sign), payments, paid: payments > 0 });
}

export const liveSubscriptions = async (uid: string) =>
  (await db.collection('subscriptions').where('uid', '==', uid).where('status', 'in', LIVE).get()).docs;

/** מבטל את כל המנויים. קודם אצל הספק, כדי שלא נציג "בוטל" כשהחיוב ממשיך. היתרה שנקנתה נשארת. */
export async function cancelAll(uid: string): Promise<void> {
  const pay = provider();
  const subs = await liveSubscriptions(uid);
  if (!pay || !subs.length) throw new HttpsError('failed-precondition', 'אין מנוי פעיל');
  // כשל במנוי אחד לא משאיר את האחרים מחויבים
  let failed = false;
  for (const s of subs) {
    try {
      await pay.cancel(s.get('ref') as string);
      await s.ref.update({ status: 'canceled', canceledAt: FieldValue.serverTimestamp() });
    } catch (err) {
      failed = true;
      logger.error('subscription cancel failed', { subscription: s.id, err: String(err).slice(0, 300) });
    }
  }
  if (failed) throw new HttpsError('unavailable', 'הביטול לא הצליח. נסו שוב, או כתבו ל-info@lawtics.co.il ונבטל בשבילכם.');
}
