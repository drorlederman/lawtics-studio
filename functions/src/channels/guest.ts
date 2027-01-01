import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import { writeAudit } from '../lib/audit';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { GUEST_DAYS } from '../lib/guests';
import { consumeQuota } from '../lib/quota';
import { getTrial, parseLimits, QuotaError, RENEWS } from '../lib/quotas';
import { normalizeEmail } from '../lib/roles';
import { sendMailNow } from '../mail/send';
import { newInvite } from '../orgs';
import { linkRef, siteUrl, type CaseRef, type Channel, type Link } from './store';
import { sendText, type Button } from './telegram';

/**
 * שימוש בבוט בלי חשבון. לכל שיחה נפתח מרחב משלה: "ארגון" מסוג guest עם חבר יחיד, שאינו חשבון
 * ב-Firebase Auth. כך כל הבדיקות הקיימות (חברות, גישה לתיק) חלות עליו, והוא מופרד מכל משרד.
 */
export const MAX_GUEST_CASES = 5;

let keyCache: string | null = null;

/** מפתח קבוע שנוצר פעם אחת. לא נגזר מהטוקן של הבוט, כדי שהחלפת טוקן לא תחדש ניסיונות וחסימות. */
async function guestKey(): Promise<string> {
  keyCache ??= await db.runTransaction(async (tx) => {
    const ref = db.doc('platformSettings/guestKey');
    const old = (await tx.get(ref)).get('key') as string | undefined;
    if (old) return old;
    const key = randomBytes(32).toString('hex');
    tx.set(ref, { key });
    return key;
  });
  return keyCache;
}

/** מזהה קבוע לשיחה, שאי אפשר להסיק ממנו את מזהה הטלגרם. קבוע, כדי שמחיקה לא תחדש את המכסה באמצע החודש. */
export async function guestUid(channel: Channel, chatId: string): Promise<string> {
  return `guest-${createHmac('sha256', await guestKey()).update(`${channel}:${chatId}`).digest('hex').slice(0, 24)}`;
}

export const GUEST_TERMS = (drafts: number, edits: number) =>
  [
    'שלום! אני עוזר להכין מסמכים משפטיים ב-Word. אפשר להתחיל מיד, בלי הרשמה ובלי למסור שם.',
    '',
    `בלי חשבון אפשר להכין בכל חודש ${drafts === 1 ? 'מסמך אחד' : `${drafts} מסמכים`}, עם ${edits} סבבי תיקונים.`,
    '',
    'לפני שמתחילים:',
    '1. המסמכים נכתבים בבינה מלאכותית ויכולות להיות בהם טעויות. זה לא ייעוץ משפטי.',
    '2. האחריות לבדוק כל מסמך עם עורך דין לפני שמשתמשים בו היא שלך.',
    '3. ההודעות והקבצים עוברים דרך טלגרם ונשמרים גם אצלה.',
    '4. מנהל המערכת רואה נתוני שימוש (כמות, סוג וגודל קבצים, תאריכים ועלות). הוא לא רואה את התוכן ולא את שמות הקבצים.',
    `5. אפשר למחוק הכול בכל רגע: "עוד אפשרויות" ואז "מחיקת כל המסמכים שלי". מה שלא היה בשימוש ${GUEST_DAYS} יום נמחק.`,
    '',
    `מדיניות הפרטיות: ${siteUrl('/privacy')}`,
    `כבר יש לך חשבון? מחברים אותו כאן: ${siteUrl('/messaging')}`,
  ].join('\n');

export async function offerGuest(channel: Channel, chatId: string): Promise<void> {
  // ניסיון אחד לכל שיחה: אחרי שהמסמכים עברו לחשבון, ממשיכים עם החשבון
  if ((await db.doc(`userStats/${await guestUid(channel, chatId)}`).get()).get('claimed') === true) {
    await sendText(chatId, `המסמכים מהצ'אט הזה כבר עברו לחשבון באתר. כדי להמשיך מכאן, מחברים את הטלגרם לחשבון: ${siteUrl('/messaging')}`);
    return;
  }
  const t = await getTrial();
  await sendText(chatId, GUEST_TERMS(t.drafts, t.edits), [[{ text: 'קראתי ואני מסכים/ה, להתחיל', data: 'guestok' }]]);
}

/** פותח מרחב אנונימי, רק אחרי שאושרו התנאים. לא שומר שם או פרט מזהה אחר. */
export async function createGuest(id: string, channel: Channel, chatId: string): Promise<boolean> {
  const uid = await guestUid(channel, chatId);
  const org = db.collection('orgs').doc();
  const c = org.collection('cases').doc();
  return db.runTransaction(async (tx) => {
    const [l, stats] = await Promise.all([tx.get(linkRef(id)), tx.get(db.doc(`userStats/${uid}`))]);
    if (l.exists || stats.get('claimed') === true) return false;
    const now = FieldValue.serverTimestamp();
    // בלי createdAt: רשימות הארגונים של מנהל המערכת ממוינות לפיו, ומרחבים אנונימיים לא נכללים בהן
    tx.set(org, { name: 'המסמכים שלי', kind: 'guest', plan: 'trial', tracks: ['private'], guestUid: uid, guestLink: id, guestAt: now });
    tx.set(org.collection('members').doc(uid), { role: 'partner', status: 'active', joinedAt: now });
    writeCase(tx, c, uid, 'התיק שלי');
    tx.set(linkRef(id), {
      channel,
      chatId,
      uid,
      name: '',
      guestOrg: org.id,
      guestActiveAt: Timestamp.now(),
      origin: randomBytes(16).toString('hex'),
      authTime: 0,
      linkedAt: Timestamp.now(),
      // המרחב נמחק אחרי חוסר שימוש; אין כאן כניסה לחשבון שצריך לחדש
      expiresAt: Timestamp.fromMillis(Date.now() + 3650 * 86_400_000),
      termsAt: now,
      current: { orgId: org.id, caseId: c.id },
      currentAt: now,
    });
    tx.set(db.doc(`userStats/${uid}`), { guest: true, channel, lastAt: now }, { merge: true });
    return true;
  });
}

function writeCase(tx: FirebaseFirestore.Transaction, c: FirebaseFirestore.DocumentReference, uid: string, title: string) {
  const now = FieldValue.serverTimestamp();
  const orgId = c.parent.parent!.id;
  tx.set(c, { title, track: 'private', caseType: 'client', tags: [], parties: [], status: 'open', messaging: true, createdBy: uid, createdAt: now, updatedAt: now });
  tx.set(c.collection('access').doc(uid), { uid, orgId, caseId: c.id, role: 'owner', grantedBy: uid, grantedAt: now });
}

export async function newGuestCase(id: string, link: Link, title: string): Promise<CaseRef | null> {
  const orgId = link.guestOrg!;
  const c = db.collection(`orgs/${orgId}/cases`).doc();
  return db.runTransaction(async (tx) => {
    const [l, cases] = await Promise.all([tx.get(linkRef(id)), tx.get(db.collection(`orgs/${orgId}/cases`))]);
    if (l.get('guestOrg') !== orgId || cases.size >= MAX_GUEST_CASES) return null;
    writeCase(tx, c, link.uid, title);
    return { orgId, caseId: c.id, title };
  });
}

const CODE_MS = 15 * 60_000;
const CODE_TRIES = 5;
const codeHash = (code: string, uid: string) => createHmac('sha256', uid).update(code).digest('hex');
const LATER = 'יצרתי כבר כמה בקשות היום. אפשר לנסות שוב מחר.';

/**
 * פתיחת חשבון מתוך הצ'אט, שלב 1: קוד למייל. ההזמנה פותחת הרשמה לכתובת, ולכן קודם מוודאים
 * שהכותב מחזיק בתיבה. אחרת אפשר היה לתפוס חשבון על שם מייל של אדם אחר.
 */
export async function sendCode(id: string, link: Link, rawEmail: string): Promise<{ sent: boolean; reply: string }> {
  const parsed = z.string().trim().email().max(320).safeParse(rawEmail);
  if (!parsed.success) return { sent: false, reply: 'זו לא נראית כתובת מייל תקינה. אפשר לכתוב אותה שוב?' };
  const email = normalizeEmail(parsed.data);
  // הגבלה לשיחה, וגם לכתובת: שלא יציפו תיבה של אדם אחר מכמה שיחות
  if (!(await consumeQuota(link.uid, 'guestInvite')) || !(await consumeQuota(`mail:${email}`, 'guestInvite'))) return { sent: false, reply: LATER };
  const code = String(randomInt(1_000_000)).padStart(6, '0');
  await linkRef(id).update({ emailCode: { email, hash: codeHash(code, link.uid), until: Timestamp.fromMillis(Date.now() + CODE_MS), tries: 0 } });
  const ok = await sendMailNow(
    email,
    'קוד לפתיחת חשבון ב-Lawtics Studio',
    `הקוד שלך: ${code}\n\nכותבים אותו בצ'אט עם הבוט. הקוד בתוקף 15 דקות.\nאם לא ביקשת לפתוח חשבון, אפשר להתעלם מהמייל הזה.`,
  );
  return ok
    ? { sent: true, reply: `שלחתי קוד בן 6 ספרות ל-${email}. אפשר לכתוב אותו כאן. אם הוא לא הגיע, כדאי לבדוק בדואר הזבל.` }
    : { sent: false, reply: 'לא הצלחתי לשלוח מייל כרגע. אפשר לכתוב ל-info@lawtics.co.il ונעזור לפתוח חשבון.' };
}

/** שלב 2: קוד נכון יוצר הזמנה למרחב של השיחה. ביטול הקודמות, היצירה והיומן נכתבים יחד. */
export async function redeemCode(id: string, link: Link, given: string): Promise<{ done: boolean; reply: string }> {
  return db.runTransaction(async (tx) => {
    const orgRef = db.doc(`orgs/${link.guestOrg}`);
    const [l, org, limits, pending] = await Promise.all([
      tx.get(linkRef(id)),
      tx.get(orgRef),
      tx.get(db.doc(`userLimits/${link.uid}`)),
      tx.get(orgRef.collection('invites').where('status', '==', 'pending')),
    ]);
    const c = l.get('emailCode') as Link['emailCode'];
    if (l.get('guestOrg') !== org.id || org.get('kind') !== 'guest' || !c || c.until.toMillis() < Date.now() || c.tries >= CODE_TRIES) {
      return { done: true, reply: 'הקוד כבר לא בתוקף. אפשר להתחיל שוב עם "פתיחת חשבון".' };
    }
    if (parseLimits(limits.data()).blocked) return { done: true, reply: 'השימוש שלך הושהה. אפשר לפנות ל-info@lawtics.co.il' };
    if (codeHash(given.replace(/\D/g, ''), link.uid) !== c.hash) {
      tx.update(l.ref, { 'emailCode.tries': c.tries + 1 });
      return { done: false, reply: 'הקוד לא נכון. אפשר לנסות שוב.' };
    }
    for (const d of pending.docs) {
      tx.update(d.ref, { status: 'revoked', revokedBy: link.uid, revokedAt: FieldValue.serverTimestamp() });
      writeAudit(org.id, { action: 'invite.revoked', actorUid: link.uid }, tx);
    }
    const invite = newInvite({ orgId: org.id, orgName: 'המסמכים שלי', email: c.email, role: 'admin', invitedBy: link.uid }, 'not-configured');
    tx.set(invite.ref, invite.data);
    writeAudit(org.id, { action: 'member.invited', actorUid: link.uid, targetEmail: c.email, details: { role: 'admin' } }, tx);
    tx.update(l.ref, { emailCode: FieldValue.delete() });
    return {
      done: true,
      reply: [
        `פותחים את החשבון כאן, עם המייל ${c.email}:`,
        invite.link,
        '',
        'הקישור אישי ותקף שבוע. אל תעבירו אותו לאף אחד.',
        'כשההרשמה תסתיים, כל המסמכים שלך יעברו לחשבון. אחר כך מחברים שם את הטלגרם כדי להמשיך מכאן.',
      ].join('\n'),
    };
  });
}

const JOIN: Button[][] = [[{ text: 'פתיחת חשבון', data: 'join' }]];

/**
 * הודעה כשמכסה נגמרה. לפי תנאי הבוטים של טלגרם, שירות דיגיטלי שנמכר בתוך הבוט משולם ב-Stars בלבד,
 * ולכן כאן מציעים חשבון באתר ולא מזכירים מחיר או תשלום.
 */
export async function sendQuota(chatId: string, err: QuotaError): Promise<void> {
  if (err.guest && err.trial) {
    await sendText(chatId, `מה שאפשר לעשות בלי חשבון נוצל.${err.renews ? ` ${RENEWS}` : ''} אפשר גם לפתוח חשבון באתר, והמסמכים שלך יעברו אליו.`, JOIN);
    return;
  }
  await sendText(chatId, err.message);
}
