import type { Track } from '../lib/roles';

/** סוגי מסמכים לפי נתיב. זהה לרשימה ב-web/src/lib/documents.ts; שומרים מסונכרן. */
export const DOC_TYPES: Record<Track, string[]> = {
  judicial: ['הכרעת דין', 'גזר דין', 'פסק דין', 'החלטה', 'כתב אישום', 'כתב תביעה', 'כתב הגנה'],
  private: ['כתב תביעה', 'כתב הגנה', 'בקשה', 'עתירה', 'חוות דעת', 'הסכם', 'מכתב התראה'],
  prosecution: ['כתב אישום', 'ערר', 'תגובה', 'בקשה למעצר', 'טיעונים לעונש', 'הודעת ערר', 'חוברת נספחים'],
};

const COMMON_TYPES = ['פרוטוקול', 'החלטה', 'פסק דין', 'בקשה', 'תגובה', 'ראיה / מוצג', 'נספח', 'התכתבות', 'אחר'];

export function docTypesFor(track: Track): string[] {
  return [...new Set([...DOC_TYPES[track], ...COMMON_TYPES])];
}
