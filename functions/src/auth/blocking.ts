import { beforeUserCreated } from 'firebase-functions/v2/identity';
import { HttpsError } from 'firebase-functions/v2/https';
import { BOOTSTRAP_ADMIN_EMAILS, REGION } from '../config';
import { db, Timestamp } from '../lib/firebase';
import { normalizeEmail } from '../lib/roles';

/**
 * הרשמה בהזמנה בלבד: חשבון חדש נוצר רק אם יש הזמנה בתוקף לכתובת המייל,
 * או שהכתובת ברשימת מנהלי המערכת הראשונים (BOOTSTRAP_ADMIN_EMAILS).
 * דורש Identity Platform בפרויקט (blocking functions).
 */
export const beforeCreate = beforeUserCreated({ region: REGION }, async (event) => {
  const email = event.data?.email ? normalizeEmail(event.data.email) : '';
  if (!email) throw new HttpsError('invalid-argument', 'נדרשת כתובת מייל');

  const bootstrap = BOOTSTRAP_ADMIN_EMAILS.value()
    .split(',')
    .map(normalizeEmail)
    .filter(Boolean);
  if (bootstrap.includes(email)) return;

  const invites = await db
    .collectionGroup('invites')
    .where('email', '==', email)
    .where('status', '==', 'pending')
    .where('expiresAt', '>', Timestamp.now())
    .limit(1)
    .get();

  if (invites.empty) {
    throw new HttpsError('permission-denied', 'ההרשמה אפשרית רק בהזמנה');
  }
  return;
});
