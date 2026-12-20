import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod/v4';
import { trackModelUsage } from '../lib/usage';
import { REDACT_MODEL, VERTEX_REGION, isEmulator } from '../config';

/**
 * השחרת פרטים מזהים לפני פרסום בספרייה הכללית.
 * שני שלבים: ביטויים רגולריים לתבניות קבועות (ת"ז, טלפון, מייל, חשבון בנק, לוחית רישוי),
 * ואחריהם Claude שמזהה שמות, כתובות ומספרי תיקים. בסוף בודקים שוב בביטויים הרגולריים.
 */

export const PLACEHOLDERS = {
  person: '[שם]',
  id: '[מספר זהות]',
  phone: '[טלפון]',
  email: '[דוא"ל]',
  address: '[כתובת]',
  caseNumber: '[מספר תיק]',
  plate: '[מספר רכב]',
  account: '[מספר חשבון]',
  birthDate: '[תאריך לידה]',
  other: '[פרט מזהה]',
} as const;
type Kind = keyof typeof PLACEHOLDERS;

const PATTERNS: Array<[Kind, RegExp]> = [
  ['email', /[\w.+-]+@[\w-]+(\.[\w-]+)+/g],
  // טלפון ישראלי: 05X-XXXXXXX, 0X-XXXXXXX, +972
  ['phone', /(?:\+972[-\s]?|\b0)(?:[23489]|5\d|7\d)[-\s]?\d{3}[-\s]?\d{4}\b/g],
  // תעודת זהות: 9 ספרות (גם עם מקף לפני ספרת הביקורת), או 8 ספרות אחרי "ת.ז"
  ['id', /\b\d{8}[-\s]?\d\b/g],
  ['id', /(?:ת\.?\s?ז\.?|ת"ז|תעודת זהות)[:\s]*\d{5,9}/g],
  // לוחית רישוי: 12-345-67 או 123-45-678
  ['plate', /\b\d{2,3}-\d{2,3}-\d{2,3}\b/g],
  ['account', /(?:חשבון|ח-ן|ח"ן)(?:\s*(?:מס'|מספר))?[:\s]*\d{4,}/g],
];

export function regexRedact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [kind, re] of PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return PLACEHOLDERS[kind];
    });
  }
  return { text: out, count };
}

/** מה נשאר בטקסט שנראה כמו פרט מזהה (לבדיקה אחרי עריכה ידנית) */
const words = (s: string) => s.match(/[\p{L}\p{N}'"״׳-]+/gu) ?? [];

/**
 * המגיש רשאי רק למחוק טקסט או להוסיף סימוני השחרה. מחזיר מילים חדשות שלא היו בטקסט שהשרת השחיר,
 * כדי שאי אפשר יהיה להחזיר את הנוסח המקורי (שמות, כתובות) בשלב האישור.
 */
export function addedWords(serverTexts: string[], submitted: string): string[] {
  const allowed = new Set([...serverTexts.flatMap(words), ...Object.values(PLACEHOLDERS).flatMap(words), 'להשלמה']);
  return [...new Set(words(submitted).filter((w) => !allowed.has(w)))];
}

export function findLeaks(text: string): string[] {
  const found: string[] = [];
  for (const [, re] of PATTERNS) for (const m of text.matchAll(re)) found.push(m[0]);
  return [...new Set(found)].slice(0, 20);
}

const entitiesSchema = z.object({
  entities: z.array(
    z.object({
      text: z.string().describe('המחרוזת המדויקת כפי שהיא מופיעה בטקסט'),
      kind: z.enum(['person', 'address', 'caseNumber', 'id', 'phone', 'email', 'plate', 'account', 'birthDate', 'other']),
    }),
  ),
});

const SYSTEM = `אתה מסייע בהשחרת מסמכים משפטיים בעברית לפני פרסומם כדוגמה אנונימית.
החזר את כל המחרוזות בטקסט שמזהות אדם פרטי או את התיק עצמו, בדיוק כפי שהן כתובות (כולל קידומות כמו ה/ו/ב/ל/מ אם הן צמודות).
יש להשחיר: שמות של צדדים, עדים, קטינים, נאשמים, חשודים, מתלוננים, עורכי דין ונציגים; כינויים ושמות משפחה לבדם;
כתובות ומקומות מגורים מדויקים; מספרי זהות, טלפון, דוא"ל, רכב וחשבון; מספרי תיק, הליך ופל"א; תאריכי לידה; שמות מקומות עבודה קטנים.
אין להשחיר: שמות שופטים בפסקי דין שפורסמו, שמות בתי משפט, חוקים, פסקי דין מצוטטים, גופים ציבוריים (משטרת ישראל, מדינת ישראל), ותאריכי הליכים.
אם אינך בטוח, השחר.`;

let client: AnthropicVertex | null = null;
const CHUNK = 30_000;

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applyEntities(text: string, entities: Array<{ text: string; kind: Kind }>): string {
  // מחרוזות ארוכות קודם, כדי ששם מלא יוחלף לפני שם פרטי
  const sorted = [...entities].filter((e) => e.text.trim().length >= 2).sort((a, b) => b.text.length - a.text.length);
  let out = text;
  for (const e of sorted) out = out.replace(new RegExp(escapeRe(e.text.trim()), 'g'), PLACEHOLDERS[e.kind]);
  return out;
}

export interface Redacted {
  text: string;
  count: number;
  /** הישויות שזוהו, כדי להשחיר אותן גם בכותרת ובנושאים */
  entities: Array<{ text: string; kind: Kind }>;
}

/** השחרת טקסט קצר (כותרת, נושא) לפי הישויות שזוהו בגוף המסמך */
export function redactShort(s: string, entities: Redacted['entities']): string {
  return regexRedact(applyEntities(s, entities)).text;
}

export async function redact(projectId: string, text: string): Promise<Redacted> {
  const first = regexRedact(text);
  if (isEmulator()) return { ...first, entities: [] };
  if (!client) client = new AnthropicVertex({ projectId, region: VERTEX_REGION.value() });

  const entities: Array<{ text: string; kind: Kind }> = [];
  for (let i = 0; i < first.text.length; i += CHUNK) {
    const chunk = first.text.slice(i, i + CHUNK);
    const res = await client.messages.parse({
      model: REDACT_MODEL.value(),
      max_tokens: 8000,
      system: SYSTEM,
      output_config: { effort: 'low', format: zodOutputFormat(entitiesSchema) },
      messages: [{ role: 'user', content: `<document>\n${chunk}\n</document>` }],
    });
    await trackModelUsage(REDACT_MODEL.value(), res.usage);
    if (res.stop_reason === 'refusal') throw new Error('redaction-refused');
    if (!res.parsed_output) throw new Error(`redaction-empty (${res.stop_reason})`);
    entities.push(...res.parsed_output.entities);
  }
  const out = regexRedact(applyEntities(first.text, entities));
  return { text: out.text, count: first.count + entities.length + out.count, entities };
}
