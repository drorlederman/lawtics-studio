import { logger } from 'firebase-functions/v2';
import { trackModelUsage, type TokenUsage } from './usage';
import { CLASSIFY_MODEL, DRAFT_MODEL } from '../config';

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
 * או לא קיים באזור), חוזר על הקריאה עם מודל הניסוח, שכבר מופעל.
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
    const fallback = DRAFT_MODEL.value();
    if (!modelUnavailable(err) || fallback === fast) throw err;
    logger.warn('fast model unavailable, falling back', { fast, fallback, err: String(err).slice(0, 300) });
    return run(fallback);
  }
}

/** תיאור קצר של שגיאה לשמירה על המסמך, בלי תוכן מסמכים */
export function errorDetail(err: unknown): string {
  const e = err as { status?: number; code?: number | string; name?: string };
  const head = [e.name, e.status ?? e.code].filter(Boolean).join(' ');
  return `${head ? `${head}: ` : ''}${String((err as Error)?.message ?? err)}`.replace(/\s+/g, ' ').slice(0, 300);
}
