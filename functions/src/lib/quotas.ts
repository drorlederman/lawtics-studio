import { HttpsError } from 'firebase-functions/v2/https';
import { db, FieldValue } from './firebase';

/**
 * מכסות פעולה לכל משתמש, באתר ובערוצי ההודעות. נאכפות בשרת לפני כל פעולה.
 *   platformSettings/trial   הגדרות הניסיון החינמי
 *   userLimits/{uid}         מכסה אישית שמנהל המערכת קבע (גוברת על ברירת המחדל)
 *   userGrants/{uid}         מה שנקנה בתשלום. נוסף על מכסת הניסיון (billing/ledger.ts)
 *   userStats/{uid}          מונים: מספרים ותאריכים בלבד, בלי תוכן ובלי שמות
 * המכסה מתאפסת בתחילת כל חודש קלנדרי (UTC). בארגון בניסיון (plan = trial) מה שנקנה נוסף עליה, ולא מתאפס עד שהוא מנוצל.
 * אצל לקוח רגיל ברירת המחדל היא בלי הגבלה.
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
    /** המכסה נגמרה ותתחדש בתחילת החודש הבא */
    readonly renews = false,
  ) {
    super('resource-exhausted', message);
  }
}

export const RENEWS = 'המכסה תתחדש בתחילת החודש הבא.';
const WORDS: Record<Unit, string> = { drafts: 'המסמכים', edits: 'סבבי התיקונים', documents: 'הקבצים להעלאה' };

export type Counts = Partial<Record<Unit, number>>;
export interface StatsDoc {
  /** מה שנוצל החודש בניסיון, ועוד trialBase */
  trial?: Counts;
  /** כמה ממה שנקנה כבר נוצל לפני החודש הזה */
  trialBase?: Counts;
  trialMonth?: string;
  month?: string;
  monthly?: Counts;
  thinRefunded?: boolean;
  wrongSideRefunds?: number;
}

/**
 * מוני הניסיון נכון לחודש הנתון. במעבר חודש החלק החינמי מתאפס, ומה שנוצל מעבר לו נרשם כניצול של מה שנקנה.
 * מונה ישן בלי trialMonth שייך לחודש הפעילות האחרון, ולכן מתאפס גם הוא רק בתחילת החודש הבא.
 */
export function trialState(unit: Unit, stats: StatsDoc, month: string, free: number, granted: number): { count: number; base: number } {
  const count = stats.trial?.[unit] ?? 0;
  // החזר של יחידה מחודש קודם יכול להוריד את המונה מתחת לבסיס
  const base = Math.min(stats.trialBase?.[unit] ?? 0, count);
  if ((stats.trialMonth ?? stats.month ?? month) === month) return { count, base };
  const bought = Math.min(granted, base + Math.max(0, count - base - free));
  return { count: bought, base: bought };
}

/** כמה מותר וכמה נוצל החודש. limit = null אומר בלי הגבלה. */
export function allowance(unit: Unit, trialOrg: boolean, trial: TrialSettings, own: UserLimits, stats: StatsDoc, month: string, granted: Counts = {}) {
  if (!trialOrg) return { used: stats.month === month ? (stats.monthly?.[unit] ?? 0) : 0, limit: own[unit] };
  const free = own[unit] ?? trial[unit];
  const bought = granted[unit] ?? 0;
  const { count, base } = trialState(unit, stats, month, free, bought);
  return { used: count - base, limit: free + Math.max(0, bought - base) };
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
  const granted = (grantsDoc.get('granted') ?? {}) as Counts;
  const month = currentMonth();
  const states = UNITS.map((u) => [u, trialState(u, stats, month, own[u] ?? trial[u], granted[u] ?? 0)] as const);
  const count = Object.fromEntries(states.map(([u, x]) => [u, x.count])) as Record<Unit, number>;
  const base = Object.fromEntries(states.map(([u, x]) => [u, x.base])) as Record<Unit, number>;
  const now = allowance(unit, trialOrg, trial, own, stats, month, granted);
  // מה שאפשר להחזיר: גם יחידה שנקנתה ונוצלה ממש לפני מעבר החודש
  return { trialOrg, trial, own, stats, granted, month, count, base, refundable: trialOrg ? count[unit] : now.used, ...now };
}

function verify(s: Awaited<ReturnType<typeof load>>, uid: string, unit: Unit) {
  if (s.own.blocked) throw new QuotaError('השימוש שלך הושהה. אפשר לפנות ל-info@lawtics.co.il', false, isGuest(uid));
  if (isGuest(uid) && !s.trial.enabled) throw new QuotaError('השימוש בלי חשבון מושהה כרגע.', true, true);
  if (s.limit !== null && s.used >= s.limit) {
    // מכסה של 0 היא חסימה, ולא תתחדש
    const renews = (s.trialOrg ? (s.own[unit] ?? s.trial[unit]) : s.limit) > 0;
    throw new QuotaError(
      s.trialOrg
        ? `${WORDS[unit]} שעומדים לרשותך נוצלו.${renews ? ` ${RENEWS}` : ''} אפשרויות להמשך מופיעות באתר, בדף "התוכנית שלי".`
        : `${WORDS[unit]} שהוקצו לך החודש נוצלו.${renews ? ` ${RENEWS}` : ''} אפשר לפנות למנהל המערכת.`,
      s.trialOrg,
      isGuest(uid),
      renews,
    );
  }
}

/** בדיקה בלי ניצול, כדי לא להתחיל פעולה שתידחה */
export async function checkUnit(orgId: string, uid: string, unit: Unit): Promise<{ left: number | null }> {
  const s = await load((r) => r.get(), orgId, uid, unit);
  verify(s, uid, unit);
  return { left: s.limit === null ? null : s.limit - s.used };
}

export interface Usage {
  /** יש תוספת למכסה שלא מתאפסת בתחילת החודש */
  extra: boolean;
  units: Record<Unit, { used: number; limit: number | null }>;
}

/** כמה נוצל וכמה מותר מכל סוג, לתצוגה. בלי ארגון: לפי סוג החשבון. */
export async function getUsage(orgId: string | undefined, uid: string): Promise<Usage> {
  const s = await load((r) => r.get(), orgId, uid, 'drafts');
  const units = Object.fromEntries(UNITS.map((u) => [u, allowance(u, s.trialOrg, s.trial, s.own, s.stats, s.month, s.granted)])) as Usage['units'];
  return { extra: s.trialOrg && UNITS.some((u) => (s.granted[u] ?? 0) > s.base[u]), units };
}

/** מה נשאר מכל סוג, לתצוגה */
export async function checkLeft(orgId: string, uid: string): Promise<Record<Unit, number | null>> {
  const { units } = await getUsage(orgId, uid);
  const left = ({ used, limit }: Usage['units'][Unit]) => (limit === null ? null : Math.max(0, limit - used));
  return Object.fromEntries(UNITS.map((u) => [u, left(units[u])])) as Record<Unit, number | null>;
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
    if (s.refundable > 0) write(tx, s, uid, unit, -1);
  });
}

/** מסמך שיצא לטובת הצד הלא נכון. גם זה מושפע מהבקשה, ולכן מוחזר עד שלוש פעמים. */
export async function refundWrongSide(orgId: string, uid: string): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const s = await load((r) => tx.get(r), orgId, uid, 'drafts');
    const n = s.stats.wrongSideRefunds ?? 0;
    if (s.refundable <= 0 || n >= 3) return false;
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
    if (s.refundable <= 0 || s.stats.thinRefunded) return false;
    write(tx, s, uid, 'drafts', -1);
    tx.set(db.doc(`userStats/${uid}`), { thinRefunded: true }, { merge: true });
    return true;
  });
}

function write(tx: FirebaseFirestore.Transaction, s: Awaited<ReturnType<typeof load>>, uid: string, unit: Unit, by: 1 | -1) {
  const { month } = s;
  const monthly = s.stats.month === month ? (s.stats.monthly ?? {}) : {};
  const total = ((s.stats as { total?: Counts }).total ?? {}) as Counts;
  const add = (c: Counts) => ({ ...c, [unit]: Math.max(0, (c[unit] ?? 0) + by) });
  tx.set(
    db.doc(`userStats/${uid}`),
    {
      month,
      monthly: add(monthly),
      total: add(total),
      ...(s.trialOrg ? { trial: add(s.count), trialBase: s.base, trialMonth: month } : {}),
      lastAt: FieldValue.serverTimestamp(),
    },
    // mergeFields ולא merge: מונים של חודש קודם צריכים להימחק ולא להתמזג
    { mergeFields: ['month', 'monthly', 'total', 'lastAt', ...(s.trialOrg ? ['trial', 'trialBase', 'trialMonth'] : [])] },
  );
}

/** הודעה בערוץ: מונה ותאריך בלבד */
export const countMessage = (uid: string) =>
  db.doc(`userStats/${uid}`).set({ messages: FieldValue.increment(1), lastAt: FieldValue.serverTimestamp() }, { merge: true });
