import { createHash } from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';
import { db, Timestamp } from './firebase';

/**
 * מכסות שימוש ל-AI ול-OCR, כדי שמשתמש (או טוקן גנוב) לא יוכל להריץ עלויות בלי הגבלה.
 * חלון קבוע לכל משתמש ולכל סוג פעולה. המונים נשמרים באוסף auditThrottle ונמחקים במדיניות ה-TTL שלו.
 */
export const QUOTAS = {
  draft: { max: 40, windowMs: 3600_000 },
  edit: { max: 40, windowMs: 3600_000 },
  question: { max: 100, windowMs: 3600_000 },
  reprocess: { max: 30, windowMs: 3600_000 },
  styleProfile: { max: 20, windowMs: 86_400_000 },
  globalProposal: { max: 20, windowMs: 86_400_000 },
  documentProcessing: { max: 1000, windowMs: 86_400_000 },
  example: { max: 200, windowMs: 86_400_000 },
  styleSample: { max: 100, windowMs: 86_400_000 },
  docTypeSuggest: { max: 300, windowMs: 3600_000 },
  booklet: { max: 20, windowMs: 3600_000 },
  channelMessage: { max: 200, windowMs: 3600_000 },
  guestInvite: { max: 3, windowMs: 86_400_000 },
  checkout: { max: 10, windowMs: 3600_000 },
  channelNotice: { max: 1, windowMs: 3600_000 },
  channelLink: { max: 10, windowMs: 3600_000 },
  semanticSearch: { max: 300, windowMs: 3600_000 },
} as const;
export type QuotaKind = keyof typeof QUOTAS;

/** מחזיר true אם הפעולה בתוך המכסה (ומונה אותה), false אם המכסה נוצלה */
export async function consumeQuota(uid: string, kind: QuotaKind): Promise<boolean> {
  const { max, windowMs } = QUOTAS[kind];
  const ref = db.doc(`auditThrottle/q-${createHash('sha256').update(`${uid}|${kind}`).digest('hex').slice(0, 40)}`);
  return db.runTransaction(async (tx) => {
    const cur = await tx.get(ref);
    const now = Date.now();
    const start = cur.get('start')?.toMillis?.() ?? 0;
    const fresh = now - start >= windowMs;
    const count = fresh ? 0 : Number(cur.get('count') ?? 0);
    if (count >= max) return false;
    tx.set(ref, {
      start: fresh ? Timestamp.fromMillis(now) : cur.get('start'),
      count: count + 1,
      expireAt: Timestamp.fromMillis(now + 2 * windowMs),
    });
    return true;
  });
}

export async function requireQuota(uid: string, kind: QuotaKind): Promise<void> {
  if (!(await consumeQuota(uid, kind))) {
    throw new HttpsError('resource-exhausted', 'הגעת למכסת השימוש לפעולה הזו. נסו שוב מאוחר יותר.');
  }
}
