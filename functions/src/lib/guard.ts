import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import type { z } from 'zod';
import { db } from './firebase';
import type { Member } from './roles';

export interface AuthedUser {
  uid: string;
  email: string;
  platformAdmin: boolean;
}

/**
 * כל פונקציה שנקראת מהלקוח עוברת כאן: משתמש מחובר, מייל מאומת ואימות דו-שלבי.
 * אותם תנאים נאכפים גם בכללי האבטחה.
 */
export function requireUser(req: CallableRequest, opts: { mfa?: boolean } = {}): AuthedUser {
  const auth = req.auth;
  if (!auth) throw new HttpsError('unauthenticated', 'נדרשת התחברות');
  const token = auth.token;
  if (!token.email || token.email_verified !== true) {
    throw new HttpsError('permission-denied', 'יש לאמת את כתובת המייל');
  }
  const mfa = opts.mfa ?? true;
  if (mfa && !token.firebase?.sign_in_second_factor) {
    throw new HttpsError('permission-denied', 'נדרש אימות דו-שלבי');
  }
  return { uid: auth.uid, email: token.email.toLowerCase(), platformAdmin: token.platformAdmin === true };
}

export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpsError('invalid-argument', 'קלט לא תקין', r.error.issues);
  return r.data;
}

export async function getMember(orgId: string, uid: string): Promise<Member | null> {
  const snap = await db.doc(`orgs/${orgId}/members/${uid}`).get();
  return snap.exists ? (snap.data() as Member) : null;
}
