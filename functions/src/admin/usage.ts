import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getAuth } from 'firebase-admin/auth';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { parse } from '../lib/guard';
import { isGuest } from '../lib/quotas';
import { DEFAULT_PRICING, clearPricingCache, getLimits, getPricing, monthKey } from '../lib/usage';
import { clearProviderCache, getProvider, verifyAnthropicKey } from '../lib/claude';
import { platformAudit, requirePlatformAdmin } from './platform';

const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });
const month = z.string().regex(/^\d{4}-\d{2}$/);

type Snap = FirebaseFirestore.DocumentSnapshot;

function summary(s: Snap | undefined) {
  const d = s?.data() ?? {};
  return {
    costUsd: Number(d.costUsd ?? 0),
    calls: Number(d.calls ?? 0),
    ocrPages: Number(d.ocrPages ?? 0),
    byModel: (d.byModel ?? {}) as Record<string, Record<string, number>>,
    byFeature: (d.byFeature ?? {}) as Record<string, { calls: number; costUsd: number }>,
  };
}

const sumOf = (all: ReturnType<typeof summary>[]) => ({
  costUsd: all.reduce((n, x) => n + x.costUsd, 0),
  calls: all.reduce((n, x) => n + x.calls, 0),
  ocrPages: all.reduce((n, x) => n + x.ocrPages, 0),
  byModel: {},
  byFeature: {},
});

/** דוח שימוש ועלויות לחודש: סיכום, לפי ארגון, לפי משתמש, לפי יום, ותקרות */
export const adminUsage = onCall(callOpts(), async (req) => {
  await requirePlatformAdmin(req);
  const { month: m } = parse(z.object({ month: month.optional() }), req.data ?? {});
  const key = m ?? monthKey();
  const root = db.doc(`usage/${key}`);
  const [total, orgs, users, days, limits, pricing, orgDocs, provider] = await Promise.all([
    root.get(),
    root.collection('orgs').get(),
    root.collection('users').orderBy('costUsd', 'desc').limit(100).get(),
    root.collection('days').get(),
    getLimits(),
    getPricing(),
    db.collection('orgs').orderBy('createdAt').select('name', 'monthlyBudgetUsd').get(),
    getProvider(),
  ]);

  const orgInfo = new Map(orgDocs.docs.map((o) => [o.id, { name: String(o.get('name') ?? ''), budget: o.get('monthlyBudgetUsd') }]));
  // מרחבים אנונימיים מוצגים כשורה אחת. אין להם createdAt, ולכן הם לא ברשימת הארגונים.
  const unlisted = orgs.docs.filter((o) => o.id !== '_personal' && !orgInfo.has(o.id));
  const orgRows = [
    // גם ארגונים בלי שימוש החודש, כדי שאפשר יהיה להגדיר להם תקרה
    ...orgDocs.docs.map((o) => o.id),
    ...orgs.docs.map((o) => o.id).filter((id) => id === '_personal'),
    ...(unlisted.length ? ['_guests'] : []),
  ].map((id) => {
    const u = id === '_guests' ? sumOf(unlisted.map(summary)) : summary(orgs.docs.find((d) => d.id === id));
    const own = orgInfo.get(id)?.budget;
    return {
      orgId: id,
      name: id === '_guests' ? 'משתמשים אנונימיים (בוט)' : id === '_personal' ? 'שימוש אישי (סגנון, ספרייה אישית)' : (orgInfo.get(id)?.name ?? id),
      monthlyBudgetUsd: typeof own === 'number' ? own : null,
      effectiveBudgetUsd: typeof own === 'number' ? own : id.startsWith('_') ? null : limits.defaultOrgMonthlyUsd,
      ...u,
    };
  });

  // מיילים של המשתמשים (עד 100) לתצוגה
  const ids = users.docs.map((u) => ({ uid: u.id }));
  const emails = new Map<string, string>();
  if (ids.length) {
    const res = await getAuth().getUsers(ids);
    res.users.forEach((u) => emails.set(u.uid, u.email ?? u.uid));
  }

  return {
    month: key,
    total: summary(total),
    orgs: orgRows.sort((a, b) => b.costUsd - a.costUsd),
    users: users.docs.map((u) => ({
      uid: u.id,
      email: emails.get(u.id) ?? (isGuest(u.id) ? `אנונימי ${u.id.slice(6, 12)}` : u.id),
      orgId: isGuest(u.id) ? null : (u.get('lastOrgId') ?? null),
      costUsd: Number(u.get('costUsd') ?? 0),
      calls: Number(u.get('calls') ?? 0),
      ocrPages: Number(u.get('ocrPages') ?? 0),
    })),
    days: days.docs
      .map((d) => ({ day: d.id, costUsd: Number(d.get('costUsd') ?? 0), calls: Number(d.get('calls') ?? 0) }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    limits,
    pricing,
    defaultPricing: DEFAULT_PRICING,
    provider,
  };
});

const usd = z.number().min(0).max(1_000_000).nullable();

/** תקרות עלות חודשיות למערכת, לארגון (ברירת מחדל) ולמשתמש */
export const adminSetLimits = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const input = parse(
    z.object({ globalMonthlyUsd: usd, defaultOrgMonthlyUsd: usd, defaultUserMonthlyUsd: usd }),
    req.data,
  );
  const clean = (v: number | null) => (v && v > 0 ? v : null);
  const data = {
    globalMonthlyUsd: clean(input.globalMonthlyUsd),
    defaultOrgMonthlyUsd: clean(input.defaultOrgMonthlyUsd),
    defaultUserMonthlyUsd: clean(input.defaultUserMonthlyUsd),
  };
  await db.doc('platformSettings/limits').set({ ...data, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
  await platformAudit({ action: 'limits.updated', actorUid: user.uid, ...data });
  return { ok: true };
});

const price = z.object({
  input: z.number().min(0).max(1000),
  output: z.number().min(0).max(1000),
  cacheRead: z.number().min(0).max(1000),
  cacheWrite: z.number().min(0).max(1000),
});

/** מחירון לחישוב העלות (דולר למיליון טוקנים, ודולר ל-1,000 עמודי OCR) */
export const adminSetPricing = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const input = parse(
    z.object({
      models: z.record(z.string().regex(/^[a-z0-9.-]{3,80}$/), price).refine((m) => Object.keys(m).length <= 20),
      ocrPer1000Pages: z.number().min(0).max(1000),
    }),
    req.data,
  );
  await db.doc('platformSettings/pricing').set({ ...input, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
  clearPricingCache();
  await platformAudit({ action: 'pricing.updated', actorUid: user.uid });
  return { ok: true };
});

/** בחירת ספק המודלים: Vertex AI (ברירת מחדל) או ה-API של Anthropic */
export const adminSetProvider = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const { provider } = parse(z.object({ provider: z.enum(['vertex', 'anthropic']) }), req.data);
  if (provider === 'anthropic' && !isEmulator()) {
    try {
      await verifyAnthropicKey();
    } catch (e) {
      logger.warn('anthropic key check failed', { error: e instanceof Error ? e.message : String(e) });
      throw new HttpsError(
        'failed-precondition',
        'לא ניתן לקרוא את המפתח ANTHROPIC_API_KEY מ-Secret Manager. ודאו שהסוד קיים ושלחשבון השירות של הפונקציות יש הרשאת Secret Manager Secret Accessor.',
      );
    }
  }
  const ref = db.doc('platformSettings/llm');
  await db.runTransaction(async (tx) => {
    const prev = (await tx.get(ref)).get('provider') ?? 'vertex';
    tx.set(ref, { provider, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
    platformAudit({ action: 'llm.provider.updated', actorUid: user.uid, from: prev, to: provider }, tx);
  });
  clearProviderCache();
  return { ok: true, provider };
});
