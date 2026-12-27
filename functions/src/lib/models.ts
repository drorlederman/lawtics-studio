import { logger } from 'firebase-functions/v2';
import { trackModelUsage, type TokenUsage } from './usage';
import { CLASSIFY_MODEL, DRAFT_MODEL, FALLBACK_MODEL } from '../config';

/**
 * שגיאות שבהן כדאי לעבור למודל אחר: המודל לא זמין בפרויקט או באזור, או שהמכסה שלו ב-Vertex נגמרה
 * (בפרויקט חדש המכסה של Haiku נמוכה מאוד, ו-429 חוזר מיד)
 */
function modelUnavailable(err: unknown): boolean {
  const status = (err as { status?: number }).status;
  const msg = String(err);
  return status === 404 || status === 403 || status === 429 || /not found|not.*available|publisher model|permission|quota exceeded/i.test(msg);
}

/**
 * מריץ קריאה עם המודל המהיר (CLASSIFY_MODEL), ואם הוא לא זמין ב-Vertex (למשל לא הופעל ב-Model Garden
 * או לא קיים באזור), חוזר על הקריאה עם מודל הגיבוי, שכבר מופעל.
 */
export async function withFastModel<T>(fn: (model: string) => Promise<T>): Promise<T> {
  const fast = CLASSIFY_MODEL.value();
  const run = async (model: string) => {
    const r = await fn(model);
    await trackModelUsage(model, (r as { usage?: TokenUsage }).usage);
    return r;
  };
  try {
    return await run(fast);
  } catch (err) {
    const fallback = FALLBACK_MODEL.value();
    if (!modelUnavailable(err) || fallback === fast) throw err;
    logger.warn('fast model unavailable, falling back', { fast, fallback, err: String(err).slice(0, 300) });
    return run(fallback);
  }
}

/**
 * המודל לא מופעל בפרויקט או באזור, או שתנאי שמירת הנתונים שלו לא אושרו.
 * ב-Vertex זה 403 או 404, וב-API של Anthropic זה 400 שמזכיר data retention.
 */
export function modelBlocked(err: unknown): boolean {
  const { status, kind } = err as { status?: number; kind?: string };
  return kind === MODEL_BLOCKED || status === 403 || status === 404 || (status === 400 && /data retention/i.test(String(err)));
}
export const MODEL_BLOCKED = 'model-blocked';

/** מריץ עם מודל הניסוח, וממשיך עם מודל הגיבוי אם הוא עוד לא מופעל, כדי שהכתיבה לא תיעצר */
export async function withDraftModel<T>(fn: (model: string) => Promise<T>): Promise<T> {
  const model = DRAFT_MODEL.value();
  const fallback = FALLBACK_MODEL.value();
  try {
    return await fn(model);
  } catch (err) {
    if (!modelBlocked(err) || !fallback || fallback === model) throw err;
    logger.warn('draft model is not enabled, falling back', { model, fallback });
    return fn(fallback);
  }
}

/** תיאור קצר של שגיאה לשמירה על המסמך, בלי תוכן מסמכים */
export function errorDetail(err: unknown): string {
  const e = err as { status?: number; code?: number | string; name?: string };
  const head = [e.name, e.status ?? e.code].filter(Boolean).join(' ');
  return `${head ? `${head}: ` : ''}${String((err as Error)?.message ?? err)}`.replace(/\s+/g, ' ').slice(0, 300);
}
