import { createHash, randomBytes } from 'node:crypto';

/** טוקן הזמנה: 32 בתים אקראיים. נשמר רק ה-hash שלו. */
export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
