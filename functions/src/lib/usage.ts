import { AsyncLocalStorage } from 'node:async_hooks';
import { HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { db, FieldValue } from './firebase';
import { getTrial, getUserLimits, isGuest, isTrialOnly } from './quotas';

/**
 * מעקב שימוש ועלות במודלים וב-OCR, ומכסות תקציב חודשיות.
 *
 * כל נקודת כניסה (טריגר או קריאה) רצה בתוך runWithUsage עם הארגון, המשתמש והתכונה.
 * הקריאות למודלים רושמות את הטוקנים לפי ההקשר הזה, בלי להעביר אותו בכל שכבה.
 *
 * מבנה הנתונים (שרת בלבד, הכללים חוסמים גישה מהלקוח):
 *   usage/{YYYY-MM}                 סיכום חודשי למערכת כולה
 *   usage/{YYYY-MM}/orgs/{orgId}    לכל ארגון ("_personal" לשימוש שלא שייך לארגון)
 *   usage/{YYYY-MM}/users/{uid}     לכל משתמש
 *   usage/{YYYY-MM}/days/{DD}       לכל יום
 * בכל אחד: costUsd, calls, ocrPages, byModel.{model}.{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,calls,costUsd},
 * byFeature.{feature}.{calls,costUsd}
 */

export type Feature = 'documents' | 'draft' | 'detect' | 'edit' | 'style' | 'library' | 'question';

export interface UsageCtx {
  orgId?: string;
  uid?: string;
  feature: Feature;
}

const storage = new AsyncLocalStorage<UsageCtx>();

/**
 * קובע את ההקשר לשאר הריצה הנוכחית (הטריגר או הקריאה) ולכל ההמשכים האסינכרוניים שלה.
 * כל הפעלה של פונקציה רצה בהקשר אסינכרוני משלה, ולכן הפעלות מקבילות לא מתערבבות.
 */
export function setUsageContext(ctx: UsageCtx): void {
  storage.enterWith(ctx);
}

export function runWithUsage<T>(ctx: UsageCtx, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

// ---------- מחירון ----------

/** מחיר לכל מיליון טוקנים בדולרים. ניתן לעדכן במסך הניהול (platformSettings/pricing). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface Pricing {
  models: Record<string, ModelPrice>;
  /** מחיר ל-1,000 עמודי OCR ב-Document AI */
  ocrPer1000Pages: number;
}

export const DEFAULT_PRICING: Pricing = {
  models: {
    'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    // $0.025 ל-1M תווים, בערך $0.1 ל-1M טוקנים (4 תווים לטוקן)
    'text-multilingual-embedding-002': { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
  },
  ocrPer1000Pages: 1.5,
};

let pricingCache: { at: number; value: Pricing } | null = null;

export async function getPricing(): Promise<Pricing> {
  if (pricingCache && Date.now() - pricingCache.at < 5 * 60_000) return pricingCache.value;
  const snap = await db.doc('platformSettings/pricing').get().catch(() => null);
  const stored = (snap?.data() ?? {}) as Partial<Pricing>;
  const value: Pricing = {
    models: { ...DEFAULT_PRICING.models, ...(stored.models ?? {}) },
    ocrPer1000Pages: typeof stored.ocrPer1000Pages === 'number' ? stored.ocrPer1000Pages : DEFAULT_PRICING.ocrPer1000Pages,
  };
  pricingCache = { at: Date.now(), value };
  return value;
}

export function clearPricingCache() {
  pricingCache = null;
}

/** מחיר של מודל לפי שם; גרסה עם תאריך או סיומת מקבלת את מחיר הבסיס */
export function priceFor(pricing: Pricing, model: string): ModelPrice | null {
  if (pricing.models[model]) return pricing.models[model];
  // ההתאמה הארוכה ביותר, כדי ש-"claude-opus-5-5" לא יתומחר לפי "claude-opus-5"
  const base = Object.keys(pricing.models)
    .filter((m) => model.startsWith(m))
    .sort((a, b) => b.length - a.length)[0];
  return base ? pricing.models[base] : null;
}

export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costOf(price: ModelPrice | null, u: TokenUsage): number {
  if (!price) return 0;
  return (
    ((u.input_tokens ?? 0) * price.input +
      (u.output_tokens ?? 0) * price.output +
      (u.cache_read_input_tokens ?? 0) * price.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * price.cacheWrite) /
    1_000_000
  );
}

// ---------- רישום ----------

export function monthKey(d = new Date()): string {
  return d.toISOString().slice(0, 7);
}

/** מפתח בטוח לשדה במפה (בלי נקודות ולוכסנים) */
const safeKey = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);

const isPaying = async (uid: string) => (await db.doc(`userGrants/${uid}`).get()).get('paid') === true;

const trialCache = new Map<string, { at: number; value: boolean }>();

/** האם השימוש הוא בתקופת ניסיון (אנונימי או חשבון שעוד לא סיים אותה). נשמר לדקה. */
async function inTrial(orgId: string | undefined, uid: string | undefined): Promise<boolean> {
  if (uid && isGuest(uid)) return true;
  if (!orgId && !uid) return false;
  const path = `${orgId ?? ''}|${uid ?? ''}`;
  const hit = trialCache.get(path);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const trial = orgId ? (await db.doc(`orgs/${orgId}`).get()).get('plan') === 'trial' : await isTrialOnly(uid!);
  // מי ששילם לא נספר בתקרה היומית של הניסיון החינמי
  const value = trial && !(uid && (await isPaying(uid)));
  if (trialCache.size > 1000) trialCache.clear();
  trialCache.set(path, { at: Date.now(), value });
  return value;
}

async function write(delta: { cost: number; calls: number; ocrPages: number; model?: string; tokens?: TokenUsage }) {
  const ctx = storage.getStore();
  if (!ctx) logger.warn('usage recorded without context');
  const feature = ctx?.feature ?? 'documents';
  const now = new Date();
  const month = monthKey(now);
  const inc = FieldValue.increment;
  const data: Record<string, unknown> = {
    costUsd: inc(delta.cost),
    calls: inc(delta.calls),
    ocrPages: inc(delta.ocrPages),
    byFeature: { [feature]: { calls: inc(delta.calls), costUsd: inc(delta.cost) } },
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (delta.model && delta.tokens) {
    data.byModel = {
      [safeKey(delta.model)]: {
        inputTokens: inc(delta.tokens.input_tokens ?? 0),
        outputTokens: inc(delta.tokens.output_tokens ?? 0),
        cacheReadTokens: inc(delta.tokens.cache_read_input_tokens ?? 0),
        cacheWriteTokens: inc(delta.tokens.cache_creation_input_tokens ?? 0),
        calls: inc(1),
        costUsd: inc(delta.cost),
      },
    };
  }
  const root = db.doc(`usage/${month}`);
  const trial = await inTrial(ctx?.orgId, ctx?.uid);
  const batch = db.batch();
  batch.set(root, { month, ...data }, { merge: true });
  batch.set(root.collection('orgs').doc(ctx?.orgId ?? '_personal'), data, { merge: true });
  if (ctx?.uid) batch.set(root.collection('users').doc(ctx.uid), { ...data, ...(ctx.orgId ? { lastOrgId: ctx.orgId } : {}) }, { merge: true });
  batch.set(
    root.collection('days').doc(now.toISOString().slice(8, 10)),
    { ...data, ...(trial ? { trialUsd: inc(delta.cost) } : {}) },
    { merge: true },
  );
  await batch.commit();
}

/** נקרא אחרי כל תשובה של מודל. כשל ברישום לא מפיל את הפעולה עצמה. */
export async function trackModelUsage(model: string, usage: TokenUsage | null | undefined): Promise<void> {
  if (!usage) return;
  try {
    const cost = costOf(priceFor(await getPricing(), model), usage);
    await write({ cost, calls: 1, ocrPages: 0, model, tokens: usage });
  } catch (err) {
    logger.error('usage tracking failed', { model, err: String(err) });
  }
}

export async function trackOcrPages(pages: number): Promise<void> {
  if (pages <= 0) return;
  try {
    const cost = (pages * (await getPricing()).ocrPer1000Pages) / 1000;
    await write({ cost, calls: 0, ocrPages: pages });
  } catch (err) {
    logger.error('usage tracking failed', { pages, err: String(err) });
  }
}

// ---------- מכסות תקציב ----------

/** תקרות חודשיות בדולרים. null או 0 = ללא הגבלה. */
export interface Limits {
  globalMonthlyUsd: number | null;
  defaultOrgMonthlyUsd: number | null;
  defaultUserMonthlyUsd: number | null;
}

export async function getLimits(): Promise<Limits> {
  const snap = await db.doc('platformSettings/limits').get();
  const n = (v: unknown) => (typeof v === 'number' && v > 0 ? v : null);
  return {
    globalMonthlyUsd: n(snap.get('globalMonthlyUsd')),
    defaultOrgMonthlyUsd: n(snap.get('defaultOrgMonthlyUsd')),
    defaultUserMonthlyUsd: n(snap.get('defaultUserMonthlyUsd')),
  };
}

export class BudgetError extends Error {
  constructor(public scope: 'global' | 'org' | 'user' | 'trial' | 'trial-day' | 'blocked') {
    super(`budget-exceeded:${scope}`);
  }
}

export const BUDGET_MESSAGES: Record<BudgetError['scope'], string> = {
  global: 'הגעתם לתקרת העלות החודשית של המערכת. מנהל המערכת יכול להגדיל אותה במסך "שימוש ועלויות".',
  org: 'הארגון הגיע לתקרת העלות החודשית שלו. מנהל המערכת יכול להגדיל אותה במסך "שימוש ועלויות".',
  // תקרת המשתמש מתאפסת רק בתחילת החודש, והתקרה המשותפת מתאפסת כל יום
  trial: 'הניסיון החינמי שלך לחודש הזה נוצל. אפשר להמשיך בתחילת החודש הבא, או לפנות ל-info@lawtics.co.il',
  'trial-day': 'הניסיון החינמי עמוס היום. אפשר לנסות שוב מחר, או לפנות ל-info@lawtics.co.il',
  blocked: 'השימוש שלך הושהה. אפשר לפנות ל-info@lawtics.co.il',
  user: 'הגעת לתקרת השימוש החודשית למשתמש. אפשר לפנות למנהל המערכת, או ל-info@lawtics.co.il',
};

/**
 * בודק את התקרות לפני פעולה שעולה כסף. זורק BudgetError אם אחת מהן נוצלה.
 * התקרה "רכה": הבדיקה היא לפני הפעולה, והעלות נרשמת אחריה, כך שפעולות שרצות במקביל
 * (או פעולה אחת שמבצעת כמה קריאות) יכולות לחרוג מעט. המכסות לשעה וליום מגבילות את החריגה.
 */
export async function checkBudget(orgId: string | undefined, uid: string | undefined): Promise<void> {
  const month = monthKey();
  const root = db.doc(`usage/${month}`);
  const day = new Date().toISOString().slice(8, 10);
  const [limits, total, org, orgUsage, user, trial, own, stats, today] = await Promise.all([
    getLimits(),
    root.get(),
    orgId ? db.doc(`orgs/${orgId}`).get() : Promise.resolve(null),
    root.collection('orgs').doc(orgId ?? '_personal').get(),
    uid ? root.collection('users').doc(uid).get() : Promise.resolve(null),
    getTrial(),
    uid ? getUserLimits(uid) : Promise.resolve(null),
    uid ? db.doc(`userStats/${uid}`).get() : Promise.resolve(null),
    uid ? root.collection('days').doc(day).get() : Promise.resolve(null),
  ]);
  const spent = (s: FirebaseFirestore.DocumentSnapshot | null) => Number(s?.get('costUsd') ?? 0);
  if (limits.globalMonthlyUsd && spent(total) >= limits.globalMonthlyUsd) throw new BudgetError('global');
  const orgOwn = org?.get('monthlyBudgetUsd');
  const orgLimit = typeof orgOwn === 'number' && orgOwn > 0 ? orgOwn : limits.defaultOrgMonthlyUsd;
  if (orgId && orgLimit && spent(orgUsage) >= orgLimit) throw new BudgetError('org');
  if (!uid) return;
  if (own?.blocked) throw new BudgetError('blocked');
  // בניסיון יש תקרה תמיד, גם לשימוש שלא שייך לארגון (סגנון וספרייה אישית). מכסה אישית גוברת.
  const onTrial = orgId ? org?.get('plan') === 'trial' : await isTrialOnly(uid);
  const paying = onTrial && (await isPaying(uid));
  if (onTrial && !paying && Number(today?.get('trialUsd') ?? 0) >= trial.dailyUsd) throw new BudgetError('trial-day');
  // עלות החודש מהצ'אט האנונימי שממנו החשבון נפתח
  const carried = stats?.get('carried.month') === month ? Number(stats?.get('carried.usd') ?? 0) : 0;
  const mine = spent(user) + carried;
  if (own && own.monthlyUsd !== null) {
    if (mine >= own.monthlyUsd) throw new BudgetError(onTrial && !paying ? 'trial' : 'user');
  } else if (paying) {
    if (mine >= trial.paidUserUsd) throw new BudgetError('user');
  } else if (onTrial) {
    if (mine >= trial.userUsd) throw new BudgetError('trial');
  } else if (limits.defaultUserMonthlyUsd && spent(user) >= limits.defaultUserMonthlyUsd) throw new BudgetError('user');
}

/** לקריאות מהלקוח: אותה בדיקה, עם שגיאה שהממשק מציג */
export async function requireBudget(orgId: string | undefined, uid: string | undefined): Promise<void> {
  try {
    await checkBudget(orgId, uid);
  } catch (err) {
    if (err instanceof BudgetError) throw new HttpsError('resource-exhausted', BUDGET_MESSAGES[err.scope]);
    throw err;
  }
}
