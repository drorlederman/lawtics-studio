import { db } from '../lib/firebase';
import { UNITS, type Unit } from '../lib/quotas';

/** מה נמכר. המחירים נקבעים במסך המנהל (platformSettings/plans). תוכנית בלי מחיר לא מוצגת למכירה. */
export interface Plan extends Record<Unit, number> {
  id: 'pack' | 'monthly';
  name: string;
  /** מחיר סופי לצרכן, כולל מע"מ. null = עוד לא נמכר */
  priceIls: number | null;
}

export const DEFAULT_PLANS: Plan[] = [
  { id: 'pack', name: 'חבילת מסמכים', priceIls: null, drafts: 3, edits: 15, documents: 60 },
  { id: 'monthly', name: 'מנוי חודשי', priceIls: null, drafts: 10, edits: 50, documents: 200 },
];

export function parsePlans(d: Record<string, unknown> | undefined): Plan[] {
  const n = (v: unknown, fallback: number) => (typeof v === 'number' && v >= 0 ? v : fallback);
  return DEFAULT_PLANS.map((base) => {
    const p = (d?.[base.id] ?? {}) as Partial<Plan>;
    return {
      id: base.id,
      name: typeof p.name === 'string' && p.name ? p.name : base.name,
      priceIls: typeof p.priceIls === 'number' && p.priceIls > 0 ? p.priceIls : null,
      ...(Object.fromEntries(UNITS.map((u) => [u, n(p[u], base[u])])) as Record<Unit, number>),
    };
  });
}

export const getPlans = async () => parsePlans((await db.doc('platformSettings/plans').get()).data());
