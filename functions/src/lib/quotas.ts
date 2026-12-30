import { HttpsError } from 'firebase-functions/v2/https';
import { db, FieldValue } from './firebase';

/**
 * מכסות פעולה לכל משתמש, באתר ובערוצי ההודעות. נאכפות בשרת לפני כל פעולה.
 *   platformSettings/trial   הגדרות הניסיון החינמי
 *   userLimits/{uid}         מכסה אישית שמנהל המערכת קבע (גוברת על ברירת המחדל)
 *   userGrants/{uid}         מה שנקנה בתשלום. נוסף על מכסת הניסיון (billing/ledger.ts)
 *   userStats/{uid}          מונים: מספרים ותאריכים בלבד, בלי תוכן ובלי שמות
 * בארגון בניסיון (plan = trial) המכסה היא לכל החיים; אצל לקוח רגיל היא חודשית, וברירת המחדל היא בלי הגבלה.
 */
export const UNITS = ['drafts', 'edits', 'documents'] as const;
export type Unit = (typeof UNITS)[number];

export interface TrialSettings {
  enabled: boolean;
  drafts: number;
  edits: number;
  documents: number;
  /** תקרת עלות חודשית למשתמש בניסיון, בדולרים */
  userUsd: number;
  /** תקרת עלות חודשית למשתמש ששילם, בדולרים */
  paidUserUsd: number;
  /** תקרת עלות יומית לכל המשתמשים בניסיון יחד, בדולרים */
  dailyUsd: number;
}
export const DEFAULT_TRIAL: TrialSettings = { enabled: true, drafts: 1, edits: 3, documents: 20, userUsd: 3, paidUserUsd: 30, dailyUsd: 10 };

export interface UserLimits {
  drafts: number | null;
  edits: number | null;
  documents: number | null;
  monthlyUsd: number | null;
  blocked: boolean;
}

const num = (v: unknown): number | null => (typeof v === 'number' && v >= 0 ? v : null);

export function parseTrial(d: Record<string, unknown> | undefined): TrialSettings {
  const n = (k: Exclude<keyof TrialSettings, 'enabled'>) => num(d?.[k]) ?? DEFAULT_TRIAL[k];
  return { enabled: d?.enabled !== false, drafts: n('drafts'), edits: n('edits'), documents: n('documents'), userUsd: n('userUsd'), paidUserUsd: n('paidUserUsd'), dailyUsd: n('dailyUsd') };
}
export function parseLimits(d: Record<string, unknown> | undefined): UserLimits {
  return { drafts: num(d?.drafts), edits: num(d?.edits), documents: num(d?.documents), monthlyUsd: num(d?.monthlyUsd), blocked: d?.blocked === true };
}
export const getTrial = async () => parseTrial((await db.doc('platformSettings/trial').get()).data());
export const getUserLimits = async (uid: string) => parseLimits((await db.doc(`userLimits/${uid}`).get()).data());

/** משתמש אנונימי מערוץ הודעות. אין לו חשבון ב-Firebase Auth, ולכן אין לו גישה מהאתר. */
export const isGuest = (uid: string) => uid.startsWith('guest-');

export class QuotaError extends HttpsError {
  constructor(
    message: string,
    readonly trial: boolean,
    readonly guest: boolean,
  ) {
    super('resource-exhausted', message);
  }
}

const WORDS: Record<Unit, string> = { drafts: 'המסמכים', edits: 'סבבי התיקונים', documents: 'הקבצים להעלאה' };

export type Counts = Partial<Record<Unit, number>>;
export interface StatsDoc {
  trial?: Counts;
  month?: string;
  monthly?: Counts;
  thinRefunded?: boolean;
  wrongSideRefunds?: number;
}

/** כמה מותר וכמה נוצל. limit = null אומר בלי הגבלה. */
export function allowance(unit: Unit, trialOrg: boolean, trial: TrialSettings, own: UserLimits, stats: StatsDoc, month: string, granted: Counts = {}) {
  const used = trialOrg ? (stats.trial?.[unit] ?? 0) : stats.month === month ? (stats.monthly?.[unit] ?? 0) : 0;
  if (!trialOrg) return { used, limit: own[unit] };
  return { used, limit: (own[unit] ?? trial[unit]) + (granted[unit] ?? 0) };
}

const currentMonth = () => new Date().toISOString().slice(0, 7);
type Reader = (ref: FirebaseFirestore.DocumentReference) => Promise<FirebaseFirestore.DocumentSnapshot>;

/**
 * מי שאין לו אף ארגון רגיל נחשב בניסיון. גם מי שנרשם בעקבות הזמנה ועוד לא קיבל אותה:
 * כל אחד יכול לקבל הזמנה דרך הבוט, ולכן חוסר מידע נחשב ניסיון ולא שימוש חופשי.
 */
export const trialOnlyOf = (user: Snap, stats: Snap) => stats.get('trialOnly') === true || !((user.get('orgIds') ?? []) as string[]).length;
type Snap = FirebaseFirestore.DocumentSnapshot;

/** מי שכל השימוש שלו בניסיון. אין לו גישה לספרייה הכללית. */
export async function isTrialOnly(uid: string): Promise<boolean> {
  if (isGuest(uid)) return true;
  const [user, stats] = await Promise.all([db.doc(`users/${uid}`).get(), db.doc(`userStats/${uid}`).get()]);
  return trialOnlyOf(user, stats);
}

async function load(read: Reader, orgId: string | undefined, uid: string, unit: Unit) {
  const [scope, trialDoc, limitsDoc, statsDoc, grantsDoc] = await Promise.all([
    read(db.doc(orgId ? `orgs/${orgId}` : `users/${uid}`)),
    read(db.doc('platformSettings/trial')),
    read(db.doc(`userLimits/${uid}`)),
    read(db.doc(`userStats/${uid}`)),
    read(db.doc(`userGrants/${uid}`)),
  ]);
  // שימוש אישי שלא שייך לארגון (סגנון, ספרייה אישית) נחשב ניסיון אצל מי שיש לו רק ארגון בניסיון
  const trialOrg = orgId ? scope.get('plan') === 'trial' : isGuest(uid) || trialOnlyOf(scope, statsDoc);
  const trial = parseTrial(trialDoc.data());
  const own = parseLimits(limitsDoc.data());
  const stats = (statsDoc.data() ?? {}) as StatsDoc;
  return { trialOrg, trial, own, stats, ...allowance(unit, trialOrg, trial, own, stats, currentMonth(), grantsDoc.get('granted')) };
}

function verify(s: Awaited<ReturnType<typeof load>>, uid: string, unit: Unit) {
  if (s.own.blocked) throw new QuotaError('השימוש שלך הושהה. אפשר לפנות ל-info@lawtics.co.il', false, isGuest(uid));
  if (isGuest(uid) && !s.trial.enabled) throw new QuotaError('השימוש בלי חשבון מושהה כרגע.', true, true);
  if (s.limit !== null && s.used >= s.limit) {
    throw new QuotaError(
      s.trialOrg
        ? `${WORDS[unit]} שעומדים לרשותך נוצלו. אפשרויות להמשך מופיעות באתר, בדף "התוכנית שלי".`
        : `${WORDS[unit]} שהוקצו לך החודש נוצלו. אפשר לפנות למנהל המערכת.`,
      s.trialOrg,
      isGuest(uid),
    );
  }
}

/** בדיקה בלי ניצול, כדי לא להתחיל פעולה שתידחה */
export async function checkUnit(orgId: string, uid: string, unit: Unit): Promise<{ left: number | null }> {
  const s = await load((r) => r.get(), orgId, uid, unit);
  verify(s, uid, unit);
  return { left: s.limit === null ? null : s.limit - s.used };
}

/** מה נשאר מכל סוג, לתצוגה */
export async function checkLeft(orgId: string, uid: string): Promise<Record<Unit, number | null>> {
  const all = await Promise.all(UNITS.map((u) => load((r) => r.get(), orgId, uid, u)));
  return Object.fromEntries(UNITS.map((u, i) => [u, all[i].limit === null ? null : Math.max(0, all[i].limit! - all[i].used)])) as Record<Unit, number | null>;
}

/** קובץ נספר פעם אחת. הסימון נשמר על הרשומה, ולכן עיבוד חוזר שמקדים את הטריגר לא עוקף את המכסה. */
export async function consumeDocument(orgId: string, uid: string, ref: FirebaseFirestore.DocumentReference): Promise<void> {
  await db.runTransaction(async (tx) => {
    const d = await tx.get(ref);
    if (!d.exists || d.get('counted') === true) return;
    const s = await load((r) => tx.get(r), orgId, uid, 'documents');
    verify(s, uid, 'documents');
    write(tx, s, uid, 'documents', 1);
    tx.update(ref, { counted: true });
  });
}

/** בודק ומנצל יחידה אחת בטרנזקציה, כך ששתי בקשות במקביל לא עוברות את המכסה */
export async function consumeUnit(orgId: string, uid: string, unit: Unit): Promise<void> {
  await db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, unit);
    verify(s, uid, unit);
    write(tx, s, uid, unit, 1);
  });
}

/** ספריות וסגנון: בניסיון כל קובץ נספר במכסת הקבצים. אצל לקוח רגיל אין שינוי. */
export async function consumeTrialUnit(orgId: string | undefined, uid: string, unit: Unit): Promise<void> {
  await db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, unit);
    if (s.trialOrg || s.own.blocked) {
      verify(s, uid, unit);
      write(tx, s, uid, unit, 1);
    }
  });
}

/** מחזיר יחידה כשהפעולה נכשלה אצלנו */
export async function refundUnit(orgId: string, uid: string, unit: Unit): Promise<void> {
  await db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, unit);
    if (s.used > 0) write(tx, s, uid, unit, -1);
  });
}

/** מסמך שיצא לטובת הצד הלא נכון. גם זה מושפע מהבקשה, ולכן מוחזר עד שלוש פעמים. */
export async function refundWrongSide(orgId: string, uid: string): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, 'drafts');
    const n = s.stats.wrongSideRefunds ?? 0;
    if (s.used <= 0 || n >= 3) return false;
    write(tx, s, uid, 'drafts', -1);
    tx.set(db.doc(`userStats/${uid}`), { wrongSideRefunds: n + 1 }, { merge: true });
    return true;
  });
}

/**
 * טיוטה שיצאה כמעט ריקה מוחזרת פעם אחת בלבד לכל משתמש. התוכן מושפע מהבקשה,
 * ולכן החזרה בלי הגבלה הייתה מאפשרת לעקוף את המכסה. מחזיר אם היחידה הוחזרה.
 */
export async function refundThinDraft(orgId: string, uid: string): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, 'drafts');
    if (s.used <= 0 || s.stats.thinRefunded) return false;
    write(tx, s, uid, 'drafts', -1);
    tx.set(db.doc(`userStats/${uid}`), { thinRefunded: true }, { merge: true });
    return true;
  });
}

function write(tx: FirebaseFirestore.Transaction, s: Awaited<ReturnType<typeof load>>, uid: string, unit: Unit, by: 1 | -1) {
  const month = currentMonth();
  const monthly = s.stats.month === month ? (s.stats.monthly ?? {}) : {};
  const total = ((s.stats as { total?: Counts }).total ?? {}) as Counts;
  const add = (c: Counts) => ({ ...c, [unit]: Math.max(0, (c[unit] ?? 0) + by) });
  tx.set(
    db.doc(`userStats/${uid}`),
    {
      month,
      monthly: add(monthly),
      total: add(total),
      ...(s.trialOrg ? { trial: add(s.stats.trial ?? {}) } : {}),
      lastAt: FieldValue.serverTimestamp(),
    },
    // mergeFields ולא merge: מונים של חודש קודם צריכים להימחק ולא להתמזג
    { mergeFields: ['month', 'monthly', 'total', 'lastAt', ...(s.trialOrg ? ['trial'] : [])] },
  );
}

/** הודעה בערוץ: מונה ותאריך בלבד */
export const countMessage = (uid: string) =>
  db.doc(`userStats/${uid}`).set({ messages: FieldValue.increment(1), lastAt: FieldValue.serverTimestamp() }, { merge: true });
