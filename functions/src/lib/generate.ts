import type Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { logger } from 'firebase-functions/v2';
import type { z } from 'zod/v4';
import { MODEL_BLOCKED, modelBlocked } from './models';
import { trackModelUsage } from './usage';

/**
 * כתיבה ארוכה במבנה קבוע (טיוטה, תוכנית עריכה), עם סיבה ברורה כשהיא נכשלת.
 * הפונקציה שקוראת מוגבלת ל-540 שניות, ולכן עוצרים קודם: אחרת היא נקטעת והמשתמש לא מקבל תשובה.
 */
const BUDGET_MS = 470_000;
/** ניסיון חוזר רק כשנשאר לו מספיק זמן */
const RETRY_BEFORE_MS = 150_000;

/** kind הוא תיאור טכני קצר, בלי תוכן מהמסמכים, ולכן מותר להציג אותו למנהל המערכת */
export class GenerateError extends Error {
  constructor(
    readonly code: 'refused' | 'too-long' | 'model-quota' | 'failed',
    readonly kind: string,
  ) {
    super(`${code} (${kind})`);
  }
}

export function toError(err: unknown): GenerateError {
  if (err instanceof GenerateError) return err;
  const status = (err as { status?: number }).status;
  if (modelBlocked(err)) return new GenerateError('failed', MODEL_BLOCKED);
  if (status === 429) return new GenerateError('model-quota', 'http-429');
  if (status === 413 || (status === 400 && /too long|maximum context/i.test(String(err)))) return new GenerateError('too-long', `input-${status}`);
  if (status) return new GenerateError('failed', `http-${status}`);
  return new GenerateError('failed', 'connection');
}

const retryable = (e: GenerateError) => e.kind === 'connection' || e.kind === 'bad-output' || /^http-5/.test(e.kind);

interface GenerateInput<T> {
  model: string;
  system: string;
  /** חומר שחוזר זהה בקריאה הבאה: נשמר במטמון, והקריאה הבאה משלמת עליו מעט */
  shared?: string;
  prompt: string;
  schema: T;
}

export async function generate<T extends z.ZodType>(
  client: Pick<Anthropic, 'messages'>,
  input: GenerateInput<T>,
  budgetMs = BUDGET_MS,
): Promise<z.infer<T>> {
  const started = Date.now();
  // בלי parse של ה-SDK: הוא מפענח גם תשובה שנקטעה באמצע וזורק שגיאה כללית, לפני שאפשר לבדוק למה נעצרה
  const { type, schema } = zodOutputFormat(input.schema);
  for (;;) {
    try {
      return await once(client, input, { type, schema }, budgetMs - (Date.now() - started));
    } catch (err) {
      const e = toError(err);
      const elapsed = Date.now() - started;
      logger.warn('generation failed', { code: e.code, kind: e.kind, elapsed });
      if (!retryable(e) || elapsed > Math.min(RETRY_BEFORE_MS, budgetMs / 3)) throw e;
      await new Promise((r) => setTimeout(r, Math.min(3000, budgetMs / 20)));
    }
  }
}

async function once<T extends z.ZodType>(
  client: Pick<Anthropic, 'messages'>,
  input: GenerateInput<T>,
  format: { type: 'json_schema'; schema: Record<string, unknown> },
  leftMs: number,
): Promise<z.infer<T>> {
  const stream = client.messages.stream({
    model: input.model,
    // כולל את החשיבה של המודל. הזמן הוא המגבלה בפועל
    max_tokens: 64_000,
    system: input.system,
    output_config: { effort: 'medium', format },
    messages: [
      {
        role: 'user',
        content: input.shared
          ? [
              { type: 'text', text: input.shared, cache_control: { type: 'ephemeral' } },
              { type: 'text', text: input.prompt },
            ]
          : input.prompt,
      },
    ],
  });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    stream.abort();
  }, leftMs);
  let msg: Anthropic.Message;
  try {
    msg = await stream.finalMessage();
  } catch (err) {
    // גם כתיבה שנעצרה באמצע עולה כסף ונרשמת
    await trackModelUsage(input.model, stream.currentMessage?.usage);
    throw expired ? new GenerateError('too-long', 'time-limit') : err;
  } finally {
    clearTimeout(timer);
  }
  await trackModelUsage(input.model, msg.usage);
  if (msg.stop_reason === 'refusal') throw new GenerateError('refused', 'refusal');
  if (msg.stop_reason === 'max_tokens') throw new GenerateError('too-long', 'max-tokens');
  if (msg.stop_reason === 'model_context_window_exceeded') throw new GenerateError('too-long', 'context-window');
  // Opus 5.6: הפלט לא התאים למבנה ועלול להיות קטוע. שליחה חוזרת יכולה להצליח. הערך עוד לא בטיפוסים של ה-SDK
  if ((msg.stop_reason as string) === 'schema_enforcement_failed') throw new GenerateError('failed', 'bad-output');
  const text = msg.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  try {
    return input.schema.parse(JSON.parse(text));
  } catch {
    // הודעת השגיאה המקורית יכולה לצטט מהמסמך
    throw new GenerateError('failed', 'bad-output');
  }
}

/** מה לשמור על הרשומה ומה להראות למנהל, מכל שגיאה בתהליך */
export const failureKind = (err: unknown) => (err instanceof GenerateError ? err.kind : 'internal');
