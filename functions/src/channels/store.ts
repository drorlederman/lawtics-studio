import { randomBytes } from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';
import { APP_URL } from '../config';
import { writeAudit, type AuditEvent } from '../lib/audit';
import { adminAuth, db, FieldValue, Timestamp } from '../lib/firebase';
import { getMember } from '../lib/guard';
import { canEditCase, isActive, type Member } from '../lib/roles';
import { hashToken, newToken } from '../lib/tokens';

/**
 * חיבור של חשבון מסרים (טלגרם; בהמשך וואטסאפ) למשתמש במערכת.
 * החיבור נוצר רק מתוך האתר אחרי אימות דו-שלבי, תקף 30 יום, ולא מזוהה אף פעם לפי שם או טלפון.
 * האוספים channelLinks, channelTokens ו-channelInbox סגורים ללקוח בכללי האבטחה.
 */
export const LINK_DAYS = 30;
export const TOKEN_MINUTES = 10;
/** אחרי הפסקה כזו שואלים שוב באיזה תיק מדובר, כדי שמסמך לא יישמר בתיק הלא נכון */
export const CASE_IDLE_MS = 12 * 3600_000;

export type Channel = 'telegram';

export interface CaseKey {
  orgId: string;
  caseId: string;
}
export interface CaseRef extends CaseKey {
  title: string;
}
export interface LastFile extends CaseKey {
  kind: 'document' | 'draft' | 'edit';
  id: string;
  name: string;
}
export interface PendingDraft extends CaseKey {
  id: string;
  instructions: string;
  /** המשתמש אישר, ומחכים שהמסמכים בתיק ייקראו */
  waiting?: boolean;
  /** המסמכים שהיו בתיק כששאלנו על מסמך חסר, כדי לא לשאול שוב על אותו מצב */
  asked?: string;
  missing?: string;
  /** המשתמש ביקש להמשיך גם בלי המסמך החסר */
  anyway?: boolean;
  /** לא ברור מטעם מי לכתוב: הצדדים שהוצעו, ומה שנבחר */
  sides?: string[];
  side?: string;
}
export interface HeldFile {
  id: string;
  name: string;
  mime: string;
  size: number;
}
/** מה שנשלח לפני שנבחר תיק. המזהה נמצא בכפתורי הבחירה, כדי שבחירת תיק מאוחרת לא תשמור אותו בתיק אחר. */
export interface Held {
  id: string;
  at: Timestamp;
  files: HeldFile[];
  text: string;
}
export interface Link {
  channel: Channel;
  chatId: string;
  uid: string;
  name: string;
  /** מזהה אקראי שנשמר על התוצרים בתיק, כדי שמזהה הטלגרם לא ייחשף לשאר השותפים לתיק */
  origin: string;
  /** זמן הכניסה לאתר (עם אימות דו-שלבי) שממנה נוצר החיבור */
  authTime: number;
  linkedAt: Timestamp;
  expiresAt: Timestamp;
  termsAt?: Timestamp;
  current?: CaseKey;
  currentAt?: Timestamp;
  last?: LastFile;
  pending?: PendingDraft;
  /** ההודעה הבאה היא תיאור של מסמך חדש (true) או של תיקון */
  awaitingRequest?: true | 'edit';
  /** גרסת הכפתורים שהמשתמש רואה */
  menu?: number;
  held?: Held;
  /** הוספת מסמכים מתיק אחר שהוצגה ומחכה לאישור. מועתק רק מה שהוצג. */
  copy?: { id: string; to: CaseKey; from: CaseKey; docs: string[]; at: Timestamp };
  /** שיחה בלי חשבון: המרחב הפרטי שלה, והשימוש האחרון (לפיו היא נמחקת) */
  guestOrg?: string;
  guestActiveAt?: Timestamp;
  awaitingCase?: boolean;
  awaitingEmail?: boolean;
  /** קוד שנשלח למייל בפתיחת חשבון (נשמר hash בלבד) */
  emailCode?: { email: string; hash: string; until: Timestamp; tries: number };
  /** הבקשה האחרונה שעדיין רצה */
  working?: { path: string; at: Timestamp };
}

/** נשמר על טיוטה, עריכה או מסמך שנוצרו מהערוץ, כדי להחזיר את התוצאה רק לשם */
export interface ChannelOrigin {
  origin: string;
}

export const linkId = (channel: Channel, chatId: string) => `${channel}-${chatId}`;
export const linkRef = (id: string) => db.doc(`channelLinks/${id}`);
export const siteUrl = (path = '') => `${APP_URL.value().replace(/\/$/, '')}${path}`;

export type LinkState = { state: 'ok'; link: Link } | { state: 'none' | 'expired' };

/**
 * החיבור מחליף אימות דו-שלבי בכל פעולה, ולכן כל הודעה בודקת את החשבון מחדש:
 * חסימה, איפוס אימות או החלפת סיסמה מנתקים את החיבורים (tokensValidAfterTime) וגם את הערוץ.
 */
export async function loadLink(id: string): Promise<LinkState> {
  const snap = await linkRef(id).get();
  if (!snap.exists) return { state: 'none' };
  const link = snap.data() as Link;
  if (link.expiresAt.toMillis() <= Date.now()) return { state: 'expired' };
  // לשיחה אנונימית אין חשבון לבדוק. היא מגיעה רק למרחב שנפתח עבורה.
  if (link.guestOrg) return { state: 'ok', link };
  return (await accountEmail(link.uid, link.authTime)) ? { state: 'ok', link } : { state: 'expired' };
}

/**
 * המייל של החשבון אם הוא תקין והכניסה שממנה הכול התחיל לא בוטלה מאז; אחרת null.
 * משווים לזמן הכניסה ולא לזמן החיבור, כדי שטוקן ישן לא ייצור חיבור אחרי החלפת סיסמה.
 */
export async function accountEmail(uid: string, authTime: number): Promise<string | null> {
  const user = await adminAuth.getUser(uid).catch(() => null);
  if (!user?.email || user.disabled || !user.emailVerified || !user.multiFactor?.enrolledFactors?.length) return null;
  const validAfter = user.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) : 0;
  // שתי השעות ברזולוציה של שנייה
  return authTime < validAfter - 1000 ? null : user.email;
}

/** החיבור שממנו הגיעה הבקשה, אם הוא עדיין קיים ותקף */
export async function linkByOrigin(o: ChannelOrigin): Promise<{ id: string; link: Link } | null> {
  const s = await db.collection('channelLinks').where('origin', '==', o.origin).limit(1).get();
  if (s.empty) return null;
  const l = await loadLink(s.docs[0].id);
  return l.state === 'ok' && l.link.origin === o.origin ? { id: s.docs[0].id, link: l.link } : null;
}

/** אותה בדיקה כמו באתר (חברות פעילה והרשאת עריכה בתיק), ובנוסף שהתיק אושר לשימוש בהודעות */
export async function caseFor(uid: string, key: CaseKey): Promise<CaseRef | null> {
  const path = `orgs/${key.orgId}/cases/${key.caseId}`;
  const [member, access, c] = await Promise.all([
    getMember(key.orgId, uid),
    db.doc(`${path}/access/${uid}`).get(),
    db.doc(path).get(),
  ]);
  if (!c.exists || c.get('messaging') !== true || c.get('status') === 'closed' || !canEditCase(member, access.get('role'))) return null;
  return { orgId: key.orgId, caseId: key.caseId, title: String(c.get('title') ?? 'תיק') };
}

/** את מי המשתמש מייצג בתיק. נשמר על התיק, כדי שלא ישאלו ולא ינחשו שוב בכל מסמך. */
export async function saveSide(uid: string, c: CaseKey, side: string): Promise<void> {
  const casePath = `orgs/${c.orgId}/cases/${c.caseId}`;
  await db.runTransaction(async (tx) => {
    const [member, access, doc] = await Promise.all([tx.get(db.doc(`orgs/${c.orgId}/members/${uid}`)), tx.get(db.doc(`${casePath}/access/${uid}`)), tx.get(db.doc(casePath))]);
    // הגישה יכולה להיות מוסרת באמצע שיחה
    if (!doc.exists || !canEditCase((member.data() as Member | undefined) ?? null, access.get('role'))) throw new HttpsError('permission-denied', 'אין לך יותר גישה לתיק הזה מכאן.');
    if (doc.get('represents') === side) return;
    tx.update(doc.ref, { represents: side });
    writeAudit(c.orgId, { action: 'case.side', actorUid: uid, caseId: c.caseId, details: { channel: 'telegram' } }, tx);
  });
}

const MAX_CASES = 20;

export async function listCases(uid: string): Promise<{ cases: CaseRef[]; more: boolean }> {
  const acc = await db.collectionGroup('access').where('uid', '==', uid).get();
  const keys = acc.docs
    .map((d) => d.ref.path.split('/'))
    .filter((p) => p.length === 6 && p[0] === 'orgs' && p[2] === 'cases' && p[4] === 'access' && p[5] === uid)
    .map((p) => ({ orgId: p[1], caseId: p[3] }));
  if (!keys.length) return { cases: [], more: false };
  const snaps = await db.getAll(...keys.map((k) => db.doc(`orgs/${k.orgId}/cases/${k.caseId}`)));
  const open = snaps
    .map((s, i) => ({ s, key: keys[i] }))
    .filter(({ s }) => s.exists && s.get('messaging') === true && s.get('status') !== 'closed')
    .sort((a, b) => (b.s.get('updatedAt')?.toMillis?.() ?? 0) - (a.s.get('updatedAt')?.toMillis?.() ?? 0));
  const allowed = (await Promise.all(open.slice(0, MAX_CASES * 2).map(({ key }) => caseFor(uid, key)))).filter((c) => c !== null);
  return { cases: allowed.slice(0, MAX_CASES), more: allowed.length > MAX_CASES || open.length > MAX_CASES * 2 };
}

/** החיבור הוא של המשתמש ולא של ארגון, ולכן הוא נרשם ביומן של כל ארגון שהמשתמש פעיל בו */
async function activeOrgs(uid: string): Promise<string[]> {
  const ids: string[] = ((await db.doc(`users/${uid}`).get()).get('orgIds') ?? []).slice(0, 50);
  const members = await Promise.all(ids.map((o) => getMember(o, uid)));
  return ids.filter((_, i) => isActive(members[i]));
}

function auditAll(tx: FirebaseFirestore.Transaction, orgs: string[], event: AuditEvent) {
  for (const o of orgs) writeAudit(o, event, tx);
}

const openTokens = (uid: string, channel: Channel) =>
  db.collection('channelTokens').where('uid', '==', uid).where('channel', '==', channel);

export async function createToken(uid: string, channel: Channel, authTime: number): Promise<string> {
  // 43 תווים, base64url: בדיוק מה שטלגרם מרשה בפרמטר start (עד 64, A-Za-z0-9_-)
  const token = newToken();
  const expireAt = Timestamp.fromMillis(Date.now() + TOKEN_MINUTES * 60_000);
  // קישור חדש מבטל קישורים קודמים שלא מומשו
  await db.runTransaction(async (tx) => {
    const old = await tx.get(openTokens(uid, channel));
    old.docs.forEach((d) => tx.delete(d.ref));
    tx.create(db.doc(`channelTokens/${hashToken(token)}`), { uid, channel, authTime, expireAt });
  });
  return token;
}

export type Redeemed = { state: 'ok'; email: string; origin: string } | { state: 'invalid' | 'other-account' | 'guest' };

/**
 * מימוש קישור חד-פעמי. מחליף חיבור קודם של אותו משתמש, אבל לא חיבור פעיל של חשבון אחר:
 * אחרת קישור שמישהו שלח היה מעביר בשקט את המסמכים של המקבל לחשבון של השולח.
 */
export async function redeemToken(token: string, channel: Channel, chatId: string, name: string): Promise<Redeemed> {
  const invalid = { state: 'invalid' } as const;
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return invalid;
  const tokenRef = db.doc(`channelTokens/${hashToken(token)}`);
  const issued = await tokenRef.get();
  const uid = issued.get('uid') as string | undefined;
  const authTime = Number(issued.get('authTime') ?? 0);
  if (!uid) return invalid;
  const email = await accountEmail(uid, authTime);
  if (!email) return invalid;
  const orgs = await activeOrgs(uid);
  const id = linkId(channel, chatId);
  return db.runTransaction(async (tx) => {
    const [t, mine, existing] = await Promise.all([
      tx.get(tokenRef),
      tx.get(linkRef(id)),
      tx.get(db.collection('channelLinks').where('uid', '==', uid).where('channel', '==', channel)),
    ]);
    if (!t.exists || t.get('channel') !== channel || t.get('expireAt').toMillis() <= Date.now()) return invalid;
    // מסמכים אנונימיים לא עוברים בשקט לחשבון שמאחורי הקישור, וגם לא נעלמים
    if (mine.get('guestOrg')) return { state: 'guest' } as const;
    if (mine.exists && mine.get('uid') !== uid && mine.get('expiresAt').toMillis() > Date.now()) return { state: 'other-account' } as const;
    tx.delete(tokenRef);
    existing.docs.filter((d) => d.id !== id).forEach((d) => tx.delete(d.ref));
    const now = Date.now();
    // חידוש של אותו חיבור שומר על המזהה, כדי שבקשה שרצה עכשיו עדיין תגיע
    const origin: string = mine.exists && mine.get('uid') === uid ? mine.get('origin') : randomBytes(16).toString('hex');
    tx.set(linkRef(id), {
      channel,
      chatId,
      uid,
      name,
      origin,
      authTime,
      linkedAt: Timestamp.fromMillis(now),
      expiresAt: Timestamp.fromMillis(now + LINK_DAYS * 86_400_000),
    });
    auditAll(tx, orgs, { action: 'channel.linked', actorUid: uid, details: { channel } });
    return { state: 'ok', email, origin } as const;
  });
}

/** ניתוק של כל החיבורים של משתמש בערוץ */
export async function unlink(uid: string, channel: Channel, actorUid = uid): Promise<void> {
  const orgs = await activeOrgs(uid);
  await db.runTransaction(async (tx) => {
    const [links, tokens] = await Promise.all([
      tx.get(db.collection('channelLinks').where('uid', '==', uid).where('channel', '==', channel)),
      tx.get(openTokens(uid, channel)),
    ]);
    // גם קישור שנוצר ועוד לא נפתח מתבטל
    tokens.docs.forEach((d) => tx.delete(d.ref));
    if (links.empty) return;
    links.docs.forEach((d) => tx.delete(d.ref));
    auditAll(tx, orgs, { action: 'channel.unlinked', actorUid, ...(actorUid === uid ? {} : { targetUid: uid }), details: { channel } });
  });
}

export async function acceptTerms(id: string, uid: string): Promise<void> {
  const orgs = await activeOrgs(uid);
  await db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    if (!l.exists || l.get('uid') !== uid || l.get('termsAt')) return;
    tx.update(l.ref, { termsAt: FieldValue.serverTimestamp() });
    auditAll(tx, orgs, { action: 'channel.termsAccepted', actorUid: uid, details: { channel: l.get('channel') } });
  });
}

/** ניתוק מתוך הצ'אט של חיבור יחיד, גם אם פג או שעוד לא אושרו התנאים */
export async function unlinkChat(id: string): Promise<boolean> {
  const uid = (await linkRef(id).get()).get('uid') as string | undefined;
  if (!uid) return false;
  await unlink(uid, 'telegram');
  return true;
}

/** עדכון החיבור, רק אם הוא עדיין קיים ושייך לאותו משתמש (ייתכן שנותק באמצע) */
export async function patchLink(id: string, uid: string, patch: Record<string, unknown>): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    if (!l.exists || l.get('uid') !== uid) return false;
    tx.update(l.ref, patch);
    return true;
  });
}

export interface ChannelSettings {
  enabled: boolean;
  botUsername: string;
}
export async function telegramSettings(): Promise<ChannelSettings> {
  const s = await db.doc('platformSettings/telegram').get();
  return { enabled: s.get('enabled') === true, botUsername: String(s.get('botUsername') ?? '') };
}
