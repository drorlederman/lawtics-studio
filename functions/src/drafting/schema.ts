import { z } from 'zod/v4';

/** טיוטה מובנית. הסוכן מחזיר מבנה, ומודול ה-Word מרכיב ממנו קובץ (המודל לא כותב XML). */
const party = z.object({
  label: z.string().describe('תפקיד הצד בהליך, למשל "העוררת", "המשיב", "התובע"'),
  name: z.string().describe('שם הצד'),
  details: z.array(z.string()).describe('שורות נוספות: "באמצעות ...", ב"כ, כתובת להמצאה, טלפון'),
});

export const captionSchema = z.object({
  court: z.string().describe('הערכאה, למשל "בית המשפט המחוזי בתל אביב-יפו"'),
  caseNumber: z.string().describe('מספר ההליך, או מחרוזת ריקה'),
  extraLines: z.array(z.string()).describe('שורות זיהוי נוספות (למשל מספר פל"א ותחנה), יכול להיות ריק'),
  sideA: z.array(party),
  sideB: z.array(party),
});

export const signatureSchema = z.object({
  name: z.string(),
  title: z.string().describe('תואר ודרגה, למשל "עו"ד" או "רפ"ק ... - עו"ד"'),
  role: z.string().describe('התפקיד, למשל "ב"כ העוררת"'),
});

export const citationSchema = z.object({
  citation: z.string().describe('ההפניה כפי שהיא מופיעה במסמך'),
  kind: z.enum(['law', 'case', 'other']),
});

export const draftSchema = z.object({
  caption: captionSchema,
  title: z.string().describe('כותרת המסמך, כולל סעיף החוק כשרלוונטי'),
  intro: z.array(z.string()).describe('פסקאות פתיחה לא ממוספרות (פנייה לבית המשפט, הסעד המבוקש בקצרה)'),
  sections: z
    .array(
      z.object({
        heading: z.string().describe('כותרת הפרק, או מחרוזת ריקה'),
        paragraphs: z.array(z.string()).describe('סעיפים; כל סעיף יקבל מספור רץ לאורך כל המסמך'),
      }),
    )
    .describe('פרקי גוף המסמך'),
  signature: signatureSchema,
  citations: z.array(citationSchema).describe('כל ההפניות לחקיקה ולפסיקה שבמסמך, לבדיקת מקורות'),
  openIssues: z.array(z.string()).describe('פרטים חסרים או הנחות שהמשתמש צריך לבדוק'),
});

export type Draft = z.infer<typeof draftSchema>;
