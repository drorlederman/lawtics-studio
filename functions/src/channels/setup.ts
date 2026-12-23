import { SecretMissingError, SecretUnreadableError } from '../lib/secrets';
import { TelegramError } from './telegram';

export class BadTokenError extends Error {}

/** מבנה של טוקן מ-BotFather: מספר, נקודתיים ומחרוזת ארוכה */
export const looksLikeToken = (t: string) => /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(t);

const NAME = 'TELEGRAM_BOT_TOKEN';

/** מה בדיוק חסר כדי להפעיל את הבוט, ומה לעשות. בלי הטוקן עצמו. */
export function setupProblem(err: unknown, account: string): string {
  if (err instanceof SecretMissingError) {
    return `הסוד ${NAME} לא נמצא ב-Secret Manager, או שאין בו ערך. צרו סוד בשם הזה בדיוק והדביקו בו את הטוקן מ-BotFather.`;
  }
  if (err instanceof SecretUnreadableError) {
    if (err.reason === 'api-disabled') return 'Secret Manager עדיין לא מופעל בפרויקט. פתחו את המסך שלו ב-Google Cloud ולחצו Enable.';
    if (err.reason === 'denied') {
      return `אין הרשאה לקרוא את הסוד ${NAME}, או שהוא עוד לא נוצר. ודאו שהוא קיים, ותנו ל-${account} את התפקיד Secret Manager Secret Accessor. הרשאה חדשה נכנסת לתוקף אחרי כמה דקות.`;
    }
    return `לא ניתן לקרוא את הסוד ${NAME}. ודאו שהגרסה האחרונה שלו במצב Enabled.`;
  }
  // טלגרם עונה 401 או 404 לטוקן שלא קיים
  if (err instanceof BadTokenError || (err instanceof TelegramError && (err.status === 401 || err.status === 404))) {
    return `הסוד ${NAME} נקרא, אבל הערך שבו אינו טוקן תקף. העתיקו שוב את הטוקן מ-BotFather (מספר, נקודתיים ומחרוזת ארוכה) והוסיפו גרסה חדשה לסוד.`;
  }
  if (err instanceof TelegramError && err.method === 'setWebhook' && err.status) {
    return 'הטוקן תקין, אבל טלגרם דחתה את רישום הכתובת של המערכת. זו תקלה אצלנו ולא בהגדרות שלך.';
  }
  if (err instanceof TelegramError) return 'הסוד נקרא, אבל טלגרם לא ענתה כמו שצריך. נסו שוב בעוד כמה דקות.';
  return 'ההפעלה נכשלה בגלל תקלה פנימית. נסו שוב בעוד כמה דקות.';
}
