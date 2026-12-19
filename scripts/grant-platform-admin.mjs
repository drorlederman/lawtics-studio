// מעניק הרשאת מנהל מערכת (יצירת ארגונים) למשתמש קיים.
// שימוש:  GOOGLE_CLOUD_PROJECT=lawtics-studio-dev node scripts/grant-platform-admin.mjs you@example.com
// נדרשות הרשאות admin לפרויקט (gcloud auth application-default login).
// מול האמולטור: FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 GOOGLE_CLOUD_PROJECT=demo-lawtics ...
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const email = process.argv[2];
if (!email) {
  console.error('usage: node scripts/grant-platform-admin.mjs <email> [--revoke]');
  process.exit(1);
}
const revoke = process.argv.includes('--revoke');

initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT });
const auth = getAuth();
const user = await auth.getUserByEmail(email);
const claims = { ...(user.customClaims ?? {}) };
if (revoke) delete claims.platformAdmin;
else claims.platformAdmin = true;
await auth.setCustomUserClaims(user.uid, claims);
console.log(`${revoke ? 'revoked' : 'granted'} platformAdmin for ${email} (${user.uid}). The user must sign in again.`);
