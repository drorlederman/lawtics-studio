import { getStorage } from 'firebase-admin/storage';
import { db, FieldValue, Timestamp } from './firebase';
import { HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { isEmulator } from '../config';
import { writeAudit } from './audit';
import { parseLimits, parseTrial, trialState, UNITS, type Counts, type StatsDoc, type UserLimits } from './quotas';

/** מרחב אנונימי שלא היה בו שימוש נמחק אחרי הזמן הזה */
export const GUEST_DAYS = 30;

/**
 * מחיקת המרחב האנונימי: תיקים, מסמכים, טיוטות וקבצים. מוני השימוש נשארים (מספרים בלבד),
 * כדי שמחיקה והתחלה מחדש לא יחדשו את המכסה לפני תחילת החודש.
 * הרשומה ב-guestDeletions נכתבת יחד עם הניתוק, ולכן מחיקה שנקטעה תושלם בסבב הניקוי.
 */
export async function deleteGuest(linkId: string, uid: string, idleBefore?: number): Promise<boolean> {
  const orgId = await db.runTransaction(async (tx) => {
    const l = await tx.get(db.doc(`channelLinks/${linkId}`));
    const org = l.get('guestOrg') as string | undefined;
    if (!l.exists || l.get('uid') !== uid || !org) return null;
    // מי שחזר בזמן שהניקוי רץ לא נמחק
    if (idleBefore && (l.get('guestActiveAt') as Timestamp).toMillis() >= idleBefore) return null;
    tx.delete(l.ref);
    tx.set(db.doc(`guestDeletions/${org}`), { at: FieldValue.serverTimestamp() });
    return org;
  });
  if (!orgId) return false;
  await wipe(orgId);
  return true;
}

async function wipe(orgId: string): Promise<void> {
  // רק מרחב אנונימי נמחק כאן, גם אם נשארה רשומת מחיקה. ארגון רשום לעולם לא.
  const org = await db.doc(`orgs/${orgId}`).get();
  if (org.exists && org.get('kind') !== 'guest') throw new Error('not a guest org');
  await db.recursiveDelete(db.doc(`orgs/${orgId}`));
  await getStorage().bucket().deleteFiles({ prefix: `orgs/${orgId}/`, force: true });
}

const SWEEP_MS = 3600_000;
let lastTry = 0;

/**
 * ניקוי: מרחבים שלא היו בשימוש, ומעבר שני על מחיקות (עיבוד שרץ בזמן המחיקה יכול לכתוב קובץ אחריה).
 * רץ לכל היותר פעם בשעה, מתוך פעילות רגילה של הבוט ושל מסך הניהול.
 */
export async function sweepGuests(): Promise<void> {
  const ref = db.doc('platformSettings/guestSweep');
  const now = Date.now();
  if (!isEmulator() && now - lastTry < SWEEP_MS / 4) return;
  lastTry = now;
  const mine = await db.runTransaction(async (tx) => {
    const at = ((await tx.get(ref)).get('at') as Timestamp | undefined)?.toMillis() ?? 0;
    if (now - at < SWEEP_MS) return false;
    tx.set(ref, { at: Timestamp.fromMillis(now) });
    return true;
  });
  if (!mine) return;
  const cutoff = now - GUEST_DAYS * 86_400_000;
  const [idle, again] = await Promise.all([
    db.collection('channelLinks').where('guestActiveAt', '<', Timestamp.fromMillis(cutoff)).limit(20).get(),
    db.collection('guestDeletions').where('at', '<', Timestamp.fromMillis(now - SWEEP_MS)).limit(20).get(),
  ]);
  // כשל במרחב אחד לא עוצר את השאר, והוא ינוסה שוב בסבב הבא
  const failed = (err: unknown) => logger.error('guest cleanup failed', { err: String(err).slice(0, 300) });
  for (const l of idle.docs) await deleteGuest(l.id, l.get('uid') as string, cutoff).catch(failed);
  for (const d of again.docs) await wipe(d.id).then(() => d.ref.delete()).catch(failed);
}

/**
 * קורא את מה שצריך כדי להעביר מרחב אנונימי לחשבון, ומחזיר פונקציה שכותבת את ההעברה.
 * (בטרנזקציה כל הקריאות חייבות לבוא לפני הכתיבות.)
 *
 * חיבור הטלגרם נמחק ולא מועבר: מי שקיבל הזמנה מאדם אחר לא צריך לתת לצ'אט שלו גישה לשאר התיקים
 * בחשבון. את הטלגרם מחברים מחדש באתר, עם אימות דו-שלבי.
 */
export async function prepareClaim(tx: FirebaseFirestore.Transaction, org: FirebaseFirestore.DocumentSnapshot, uid: string) {
  const guest = org.get('guestUid') as string;
  const linkRef = db.doc(`channelLinks/${org.get('guestLink')}`);
  const month = new Date().toISOString().slice(0, 7);
  const [cases, guestStats, myStats, user, link, deletion, guestLimits, myLimits, spent, grants, trialDoc] = await Promise.all([
    tx.get(org.ref.collection('cases')),
    tx.get(db.doc(`userStats/${guest}`)),
    tx.get(db.doc(`userStats/${uid}`)),
    tx.get(db.doc(`users/${uid}`)),
    tx.get(linkRef),
    tx.get(db.doc(`guestDeletions/${org.id}`)),
    tx.get(db.doc(`userLimits/${guest}`)),
    tx.get(db.doc(`userLimits/${uid}`)),
    tx.get(db.doc(`usage/${month}/users/${guest}`)),
    tx.get(db.doc(`userGrants/${uid}`)),
    tx.get(db.doc('platformSettings/trial')),
  ]);
  const paid = grants.get('paid') === true;
  const trial = parseTrial(trialDoc.data());
  // קריאת החיבור מונעת מעבר ומחיקה בו-זמנית
  if (link.get('guestOrg') !== org.id || link.get('uid') !== guest || deletion.exists) {
    throw new HttpsError('failed-precondition', 'המסמכים האלה נמחקו, ואי אפשר להעביר אותם');
  }
  if (parseLimits(guestLimits.data()).blocked) throw new HttpsError('failed-precondition', 'השימוש הושהה. אפשר לפנות ל-info@lawtics.co.il');
  const running = await Promise.all(cases.docs.flatMap((c) => ['drafts', 'edits'].map((k) => tx.get(c.ref.collection(k).where('status', 'in', ['queued', 'processing'])))));
  // מסמך שנתקע לא חוסם את המעבר לתמיד
  const recent = Date.now() - 15 * 60_000;
  if (running.some((r) => r.docs.some((d) => ((d.get('createdAt') as Timestamp | undefined)?.toMillis() ?? 0) > recent))) {
    throw new HttpsError('failed-precondition', 'עדיין מכינים לך מסמך בצ\'אט. נסו שוב בעוד כמה דקות.');
  }
  const hadOrgs = ((user.get('orgIds') ?? []) as string[]).length > 0;
  return () => {
    for (const c of cases.docs) {
      tx.delete(c.ref.collection('access').doc(guest));
      tx.set(c.ref.collection('access').doc(uid), {
        uid,
        orgId: org.id,
        caseId: c.id,
        role: 'owner',
        grantedBy: uid,
        grantedAt: FieldValue.serverTimestamp(),
      });
      writeAudit(org.id, { action: 'case.shared', actorUid: uid, targetUid: uid, caseId: c.id, details: { role: 'owner', replaced: guest } }, tx);
    }
    writeAudit(org.id, { action: 'guest.claimed', actorUid: uid, targetUid: uid, details: { from: guest } }, tx);
    tx.delete(org.ref.collection('members').doc(guest));
    tx.delete(linkRef);
    tx.update(org.ref, {
      kind: 'personal',
      createdAt: FieldValue.serverTimestamp(),
      createdBy: uid,
      guestUid: FieldValue.delete(),
      guestLink: FieldValue.delete(),
    });
    // מה שכבר נוצל בניסיון, והמכסה שמנהל המערכת קבע, עוברים יחד עם המסמכים.
    // אותו צ'אט לא יכול לפתוח ניסיון נוסף.
    tx.set(guestStats.ref, { claimed: true }, { merge: true });
    const merged = guestLimits.exists && !paid ? mergeLimits(parseLimits(guestLimits.data()), myLimits.exists ? parseLimits(myLimits.data()) : null) : null;
    const own = merged ?? parseLimits(myLimits.data());
    // רק מה שנוצל החודש עובר: המכסה של חודש קודם כבר התאפסה בשני הצדדים
    const state = (s: FirebaseFirestore.DocumentSnapshot, k: keyof Counts, limits: UserLimits, bought: number) =>
      trialState(k, (s.data() ?? {}) as StatsDoc, month, limits[k] ?? trial[k], bought);
    const counters = UNITS.map((k) => {
      const a = state(guestStats, k, parseLimits(guestLimits.data()), 0);
      const b = state(myStats, k, parseLimits(myLimits.data()), Number(grants.get(`granted.${k}`) ?? 0));
      return { k, base: b.base, count: b.base + mergeUsed(a.count - a.base, b.count - b.base, own[k] ?? trial[k]) };
    });
    const before = myStats.get('carried.month') === month ? Number(myStats.get('carried.usd') ?? 0) : 0;
    tx.set(
      myStats.ref,
      {
        trial: Object.fromEntries(counters.map((x) => [x.k, x.count])),
        trialBase: Object.fromEntries(counters.map((x) => [x.k, x.base])),
        trialMonth: month,
        carried: { month, usd: before + Number(spent.get('costUsd') ?? 0) },
        ...(hadOrgs ? {} : { trialOnly: true }),
        lastAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
    if (merged) tx.set(myLimits.ref, { ...merged, updatedAt: FieldValue.serverTimestamp(), updatedBy: guestLimits.get('updatedBy') ?? null });
  };
}

/** מכסה שנקבעה לצ'אט האנונימי חלה גם על החשבון. אם יש שתיים, המחמירה קובעת. */
export function mergeLimits(guest: UserLimits, own: UserLimits | null): UserLimits {
  if (!own) return guest;
  const min = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
  return {
    drafts: min(guest.drafts, own.drafts),
    edits: min(guest.edits, own.edits),
    documents: min(guest.documents, own.documents),
    monthlyUsd: min(guest.monthlyUsd, own.monthlyUsd),
    blocked: guest.blocked || own.blocked,
  };
}

/** השימוש מהצ'אט יורד רק מהחלק החינמי, ולא ממה שנקנה או ייקנה */
export const mergeUsed = (guest: number, own: number, free: number) => Math.max(own, Math.min(guest + own, free));
