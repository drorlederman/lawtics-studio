import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod/v4';
import { VERTEX_REGION } from '../config';
import { withFastModel } from '../lib/models';

/** כמה טקסט שולחים לסיווג. מספיק לזיהוי סוג, צדדים ותאריכים. */
export const MAX_CLASSIFY_CHARS = 60_000;

/** תחומים משפטיים (זהה לרשימה בממשק) */
export const LEGAL_FIELDS = ['אזרחי', 'פלילי', 'משפחה', 'מנהלי', 'עבודה', 'מקרקעין', 'חוזים', 'נזיקין', 'מסחרי', 'אחר'];

export const classificationSchema = z.object({
  title: z.string().describe('כותרת קצרה ותיאורית למסמך, בעברית'),
  docType: z.string().describe('סוג המסמך, אחד מהרשימה שניתנה'),
  docDate: z.string().describe('תאריך המסמך בפורמט YYYY-MM-DD, או מחרוזת ריקה אם לא ידוע'),
  party: z.string().describe('הצד שהגיש או כתב את המסמך (שם או תפקיד), או מחרוזת ריקה'),
  field: z.string().describe(`התחום המשפטי, אחד מ: ${LEGAL_FIELDS.join(', ')}`),
  topics: z.array(z.string()).describe('עד 6 נושאים משפטיים מרכזיים'),
  summary: z.string().describe('תקציר של 2-4 משפטים בעברית'),
  events: z
    .array(z.object({ date: z.string().describe('YYYY-MM-DD'), description: z.string() }))
    .describe('אירועים מתוארכים שמוזכרים במסמך, לציר הזמן של התיק'),
});
export type Classification = z.infer<typeof classificationSchema>;

let client: AnthropicVertex | null = null;
function anthropic(projectId: string) {
  if (!client) client = new AnthropicVertex({ projectId, region: VERTEX_REGION.value() });
  return client;
}

const SYSTEM = `אתה מסווג מסמכים משפטיים בתיק בעברית, במערכת ישראלית.
קרא את טקסט המסמך (ייתכן שחולץ ב-OCR ויש בו שגיאות) והחזר את השדות המבוקשים.
- docType: בחר בדיוק אחד מהסוגים ברשימה. אם אף אחד לא מתאים, "אחר".
- תאריכים תמיד בפורמט YYYY-MM-DD. אם התאריך לא ודאי, השאר ריק.
- events: רק אירועים עם תאריך מפורש בטקסט (דיונים, הגשות, החלטות, אירועים עובדתיים). לא יותר מ-30.
- אל תמציא פרטים שאינם בטקסט.`;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** ניקוי הפלט: סוג מהרשימה, תאריכים תקינים, גבולות אורך */
export function normalize(c: Classification, allowedTypes: string[]): Classification {
  return {
    title: c.title.trim().slice(0, 300),
    docType: allowedTypes.includes(c.docType) ? c.docType : 'אחר',
    docDate: ISO.test(c.docDate) ? c.docDate : '',
    party: c.party.trim().slice(0, 200),
    field: LEGAL_FIELDS.includes(c.field) ? c.field : 'אחר',
    topics: c.topics.map((t) => t.trim()).filter(Boolean).slice(0, 6),
    summary: c.summary.trim().slice(0, 2000),
    events: c.events
      .filter((e) => ISO.test(e.date) && e.description.trim())
      .slice(0, 30)
      .map((e) => ({ date: e.date, description: e.description.trim().slice(0, 500) })),
  };
}

export async function classify(
  projectId: string,
  input: { text: string; fileName: string; allowedTypes: string[] },
): Promise<Classification> {
  const text = input.text.slice(0, MAX_CLASSIFY_CHARS);
  const res = await withFastModel((model) => anthropic(projectId).messages.parse({
    model,
    max_tokens: 4000,
    system: SYSTEM,
    output_config: { effort: 'low', format: zodOutputFormat(classificationSchema) },
    messages: [
      {
        role: 'user',
        content: `סוגי מסמכים מותרים: ${input.allowedTypes.join(', ')}\nשם הקובץ: ${input.fileName}\n\n<document>\n${text}\n</document>`,
      },
    ],
  }));
  if (res.stop_reason === 'refusal') throw new Error('classification-refused');
  if (!res.parsed_output) throw new Error(`classification-empty (${res.stop_reason})`);
  return normalize(res.parsed_output, input.allowedTypes);
}
