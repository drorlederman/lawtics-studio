// בדיקת זרימה מקצה לקצה מול האמולטורים (Auth, Functions, Firestore):
// הרשמה בהזמנה בלבד, אימות מייל, אימות דו-שלבי, יצירת ארגון, הזמנה, קבלת הזמנה,
// פתיחת תיק, שיתוף, חומות סיניות והשעיה.
// אמולטור ה-Auth לא תומך ב-TOTP, ולכן הבדיקה משתמשת ב-SMS כגורם השני (באמולטור בלבד).
// הרצה: npm run test:e2e
import assert from 'node:assert/strict';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const P = 'demo-lawtics';
const AUTH = 'http://127.0.0.1:9099';
const FN = `http://127.0.0.1:5001/${P}/me-west1`;
const FS = `http://127.0.0.1:8080/v1/projects/${P}/databases/(default)/documents`;
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
initializeApp({ projectId: P });

const post = async (url, body, token) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const idt = (path, body) => post(`${AUTH}/identitytoolkit.googleapis.com/${path}?key=fake`, body);

async function latestSmsCode() {
  const r = await fetch(`${AUTH}/emulator/v1/projects/${P}/verificationCodes`).then((r) => r.json());
  return r.verificationCodes.at(-1).code;
}
async function verifyEmails() {
  const r = await fetch(`${AUTH}/emulator/v1/projects/${P}/oobCodes`).then((r) => r.json());
  for (const c of r.oobCodes.filter((c) => c.requestType === 'VERIFY_EMAIL')) await fetch(c.oobLink);
}

let phoneSeq = 0;
async function signupWithMfa(email) {
  const su = await idt('v1/accounts:signUp', { email, password: 'password123456', returnSecureToken: true });
  assert.equal(su.status, 200, `signup ${email}: ${JSON.stringify(su.body)}`);
  await idt('v1/accounts:sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: su.body.idToken });
  await verifyEmails();
  const si = await idt('v1/accounts:signInWithPassword', { email, password: 'password123456', returnSecureToken: true });
  const start = await idt('v2/accounts/mfaEnrollment:start', {
    idToken: si.body.idToken,
    phoneEnrollmentInfo: { phoneNumber: `+97250000000${++phoneSeq}` },
  });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const fin = await idt('v2/accounts/mfaEnrollment:finalize', {
    idToken: si.body.idToken,
    phoneVerificationInfo: { sessionInfo: start.body.phoneSessionInfo.sessionInfo, code: await latestSmsCode() },
  });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  return su.body.localId;
}

async function login(email) {
  const si = await idt('v1/accounts:signInWithPassword', { email, password: 'password123456', returnSecureToken: true });
  assert.ok(si.body.mfaPendingCredential, 'MFA should be required');
  const start = await idt('v2/accounts/mfaSignIn:start', {
    mfaPendingCredential: si.body.mfaPendingCredential,
    mfaEnrollmentId: si.body.mfaInfo[0].mfaEnrollmentId,
    phoneSignInInfo: {},
  });
  const fin = await idt('v2/accounts/mfaSignIn:finalize', {
    mfaPendingCredential: si.body.mfaPendingCredential,
    phoneVerificationInfo: { sessionInfo: start.body.phoneResponseInfo.sessionInfo, code: await latestSmsCode() },
  });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  return fin.body.idToken;
}

/** קריאה לפונקציה בפרוטוקול callable */
async function call(name, data, token) {
  const r = await post(`${FN}/${name}`, { data }, token);
  if (r.body.error) {
    const e = new Error(r.body.error.message);
    e.status = r.body.error.status;
    throw e;
  }
  return r.body.result;
}
async function rejects(promise, status, label) {
  try {
    await promise;
  } catch (e) {
    assert.equal(e.status, status, `${label}: expected ${status}, got ${e.status} (${e.message})`);
    console.log(`  ✓ ${label}`);
    return;
  }
  assert.fail(`${label}: expected rejection`);
}
const readDoc = (path, token) =>
  fetch(`${FS}/${path}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);

// ---------------------------------------------------------------

console.log('הרשמה');
const stranger = await idt('v1/accounts:signUp', { email: 'stranger@example.com', password: 'password123456' });
assert.notEqual(stranger.status, 200);
console.log('  ✓ הרשמה בלי הזמנה נחסמת');

const adminUid = await signupWithMfa('admin@example.com');
await getAuth().setCustomUserClaims(adminUid, { platformAdmin: true });
const adminToken = await login('admin@example.com');
console.log('  ✓ מנהל מערכת נרשם עם אימות דו-שלבי');

console.log('ארגון והזמנות');
const { orgId } = await call(
  'createOrganization',
  { name: 'משרד בדיקה', tracks: ['private', 'prosecution'], adminEmail: 'admin@example.com' },
  adminToken,
);
assert.ok(orgId);
console.log('  ✓ ארגון נוצר');

const inv = await call('inviteMember', { orgId, email: 'Lawyer@Example.com', role: 'editor' }, adminToken);
const inviteToken = new URL(inv.link).searchParams.get('token');
console.log('  ✓ הזמנה נוצרה');

const lawyerUid = await signupWithMfa('lawyer@example.com');
const lawyerToken = await login('lawyer@example.com');
console.log('  ✓ מוזמן נרשם (המייל מנורמל לאותיות קטנות)');

await rejects(call('acceptInvite', { token: 'x'.repeat(43) }, lawyerToken), 'NOT_FOUND', 'טוקן שגוי נדחה');
await rejects(call('inviteMember', { orgId, email: 'a@b.com', role: 'admin' }, lawyerToken), 'PERMISSION_DENIED', 'עורך לא מזמין');
const accepted = await call('acceptInvite', { token: inviteToken }, lawyerToken);
assert.equal(accepted.orgId, orgId);
console.log('  ✓ ההזמנה התקבלה');
await rejects(call('acceptInvite', { token: inviteToken }, lawyerToken), 'FAILED_PRECONDITION', 'אי אפשר להשתמש בהזמנה פעמיים');

console.log('תיקים');
await rejects(
  call('createCase', { orgId, title: 'x', track: 'private', caseType: 'legal' }, lawyerToken),
  'PERMISSION_DENIED',
  'עורך לא פותח תיק',
);
const { caseId } = await call(
  'createCase',
  { orgId, title: 'מדינת ישראל נ׳ פלוני', track: 'prosecution', caseType: 'legal', parties: [{ name: 'פלוני', role: 'משיב' }] },
  adminToken,
);
assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, adminToken), 200);
assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, lawyerToken), 403);
console.log('  ✓ תיק נפתח; עורך שלא שותף לא רואה אותו');

await rejects(
  call('shareCase', { orgId, caseId, uid: lawyerUid, role: 'owner' }, adminToken),
  'FAILED_PRECONDITION',
  'עורך בארגון לא מקבל הרשאת אחראי תיק',
);
await call('shareCase', { orgId, caseId, uid: lawyerUid, role: 'editor' }, adminToken);
assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, lawyerToken), 200);
console.log('  ✓ אחרי שיתוף העורך רואה את התיק');
await rejects(
  call('unshareCase', { orgId, caseId, uid: adminUid }, adminToken),
  'FAILED_PRECONDITION',
  'אי אפשר להסיר את אחראי התיק האחרון',
);

console.log('ניהול חברים');
await rejects(
  call('updateMember', { orgId, uid: adminUid, role: 'partner' }, adminToken),
  'FAILED_PRECONDITION',
  'אי אפשר להוריד את המנהל האחרון',
);
await call('updateMember', { orgId, uid: lawyerUid, status: 'suspended' }, adminToken);
assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, lawyerToken), 403);
console.log('  ✓ משתמש מושעה מאבד גישה מיד');

const audit = await fetch(`${FS}/orgs/${orgId}/audit`, { headers: { authorization: `Bearer ${adminToken}` } }).then((r) =>
  r.json(),
);
const actions = audit.documents.map((d) => d.fields.action.stringValue).sort();
assert.deepEqual(actions, [
  'case.created',
  'case.shared',
  'member.invited',
  'member.joined',
  'member.suspended',
  'org.created',
]);
console.log('  ✓ יומן הפעולות תיעד את כל הפעולות');

console.log('\nכל הבדיקות עברו');
process.exit(0);
