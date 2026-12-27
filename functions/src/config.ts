import { defineString, defineBoolean } from 'firebase-functions/params';

/**
 * אזור הפריסה. me-west1 (תל אביב) נבחר כדי שהנתונים יישארו בישראל.
 * אם יוחלט אחרת (למשל בגלל זמינות Claude ב-Vertex), משנים כאן ובקובץ ה-web.
 */
export const REGION = 'me-west1';

/** מיילים שמורשים להירשם בלי הזמנה (מנהלי המערכת הראשונים), מופרדים בפסיקים. */
export const BOOTSTRAP_ADMIN_EMAILS = defineString('BOOTSTRAP_ADMIN_EMAILS', { default: '' });

/** כתובת האפליקציה, לבניית קישורי הזמנה. */
export const APP_URL = defineString('APP_URL', { default: 'http://localhost:3000' });

/** אכיפת App Check בפונקציות. כבוי באמולטור, דלוק בסביבות אמיתיות. */
export const ENFORCE_APP_CHECK = defineBoolean('ENFORCE_APP_CHECK', { default: true });

export const INVITE_TTL_DAYS = 7;

export const isEmulator = () => process.env.FUNCTIONS_EMULATOR === 'true';

/** אזור Document AI (OCR). 'eu' כדי שהמסמכים יעובדו באירופה. */
export const DOCAI_LOCATION = defineString('DOCAI_LOCATION', { default: 'eu' });

/** אזור Claude ב-Vertex AI. 'eu' הוא אזור-על אירופי (שמירת נתונים באירופה). */
export const VERTEX_REGION = defineString('VERTEX_REGION', { default: 'eu' });

/** מודל הסיווג (לפי האפיון: Haiku לסיווג המוני). */
export const CLASSIFY_MODEL = defineString('CLASSIFY_MODEL', { default: 'claude-haiku-5-5' });

/** מודל ההשחרה לפני פרסום בספרייה הכללית. דיוק חשוב כאן יותר מעלות, ולכן Opus. */
export const REDACT_MODEL = defineString('REDACT_MODEL', { default: 'claude-opus-5-5' });

/** מודל הניסוח (לפי האפיון: Claude Opus לניסוח ולבדיקה) */
export const DRAFT_MODEL = defineString('DRAFT_MODEL', { default: 'claude-opus-5-6' });

/**
 * המודל שממשיכים איתו כשמודל הניסוח לא מופעל. Opus 5.6 מחזיר 403 ב-Vertex עד שמפעילים בפרויקט שיתוף נתונים
 * (שמירה ל-30 יום), ולכן Opus 5.5, שלא דורש זאת. גם המודל המהיר חוזר אליו.
 */
export const FALLBACK_MODEL = defineString('FALLBACK_MODEL', { default: 'claude-opus-5-5' });
