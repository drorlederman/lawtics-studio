// בדיקת זרימה מקצה לקצה מול האמולטורים (Auth, Functions, Firestore):
// הרשמה בהזמנה בלבד, אימות מייל, אימות דו-שלבי, יצירת ארגון, הזמנה, קבלת הזמנה,
// פתיחת תיק, שיתוף, חומות סיניות והשעיה.
// אמולטור ה-Auth לא תומך ב-TOTP, ולכן הבדיקה משתמשת ב-SMS כגורם השני (באמולטור בלבד).
// הרצה: npm run test:e2e
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import JSZip from 'jszip';
import { PDFDocument } from 'pdf-lib';

const P = 'demo-lawtics';
const AUTH = 'http://127.0.0.1:9099';
const FN = `http://127.0.0.1:5001/${P}/me-west1`;
const FS = `http://127.0.0.1:8080/v1/projects/${P}/databases/(default)/documents`;
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= '127.0.0.1:9199';
initializeApp({ projectId: P, storageBucket: `${P}.appspot.com` });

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
{
  // באמולטור אין SMTP: ההזמנה מסומנת "לא נשלח", וגוף המייל (עם הטוקן) נמחק מהתור
  const invRef = getFirestore().doc(`orgs/${orgId}/invites/${inv.inviteId}`);
  let st;
  for (let i = 0; i < 30 && st !== 'not-configured'; i++) {
    await new Promise((r) => setTimeout(r, 300));
    st = (await invRef.get()).get('emailStatus');
  }
  assert.equal(st, 'not-configured');
  const queued = await getFirestore().collection('mail').where('invitePath', '==', invRef.path).get();
  assert.equal(queued.size, 1);
  assert.equal(queued.docs[0].get('message'), undefined);
  assert.equal(queued.docs[0].get('delivery.state'), 'not-configured');
  console.log('  ✓ תור המייל: סטטוס שליחה בהזמנה, והקישור לא נשאר בתור');
}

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
await rejects(
  call('shareCase', { orgId, caseId, uid: adminUid, role: 'viewer' }, adminToken),
  'FAILED_PRECONDITION',
  'אחראי התיק האחרון לא מוריד את עצמו לצופה',
);
await rejects(
  call('shareCase', { orgId: '../x', caseId, uid: adminUid, role: 'viewer' }, adminToken),
  'INVALID_ARGUMENT',
  'מזהה עם תווי נתיב נדחה',
);

console.log('פרופיל סגנון');
{
  await rejects(call('buildStyleProfile', {}, adminToken), 'FAILED_PRECONDITION', 'אין פרופיל בלי מסמכים');
  const path = `users/${adminUid}/styleSamples/s1-a.txt`;
  await getStorage().bucket().file(path).save('בית המשפט הנכבד מתבקש להורות כדלקמן. '.repeat(20), { contentType: 'text/plain' });
  await getFirestore().doc(`users/${adminUid}/styleSamples/s1`).set({ name: 'a.txt', storagePath: path, contentType: 'text/plain', size: 10, status: 'uploaded' });
  let st = '';
  for (let i = 0; i < 30 && st !== 'ready'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    st = (await getFirestore().doc(`users/${adminUid}/styleSamples/s1`).get()).get('status');
  }
  assert.equal(st, 'ready');
  const r = await call('buildStyleProfile', {}, adminToken);
  assert.equal(r.sampleCount, 1);
  assert.equal(await readDoc(`users/${adminUid}/styleProfile/current`, lawyerToken), 403);
  console.log('  ✓ הפרופיל נבנה ופרטי לבעליו');
}

console.log('תבנית Word של הארגון');
{
  const template = {
    font: 'Arial', fontSize: 12, lineSpacing: 1.5, marginMm: 25, numbering: 'hebrew',
    header: { lines: ['משרד בדיקה מעודכן', 'רחוב הבדיקה 1'], align: 'center', logo: null, rule: true },
    footer: { text: 'חסוי', pageNumbers: true },
  };
  await rejects(call('setOrgTemplate', { orgId, template }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל ארגון משנה תבנית');
  await rejects(call('setOrgTemplate', { orgId, template: { ...template, font: 'Comic Sans' } }, adminToken), 'INVALID_ARGUMENT', 'גופן לא מוכר נדחה');
  const bad = { ...template, header: { ...template.header, logo: { data: Buffer.from('<svg/>').toString('base64'), contentType: 'image/png', widthMm: 30 } } };
  await rejects(call('setOrgTemplate', { orgId, template: bad }, adminToken), 'INVALID_ARGUMENT', 'לוגו שאינו תמונה נדחה');
  const prev = await call('previewOrgTemplate', { orgId, template }, adminToken);
  assert.equal(Buffer.from(prev.base64, 'base64').subarray(0, 2).toString(), 'PK');
  await call('setOrgTemplate', { orgId, template }, adminToken);
  const saved = await getFirestore().doc(`orgs/${orgId}/templates/default`).get();
  assert.equal(saved.get('template.font'), 'Arial');
  const tAudit = await getFirestore().collection(`orgs/${orgId}/audit`).where('action', '==', 'template.updated').get();
  assert.ok(tAudit.size >= 1);
  await rejects(call('previewOrgTemplate', { orgId, template }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל ארגון מפיק תצוגה מקדימה');
  console.log('  ✓ תבנית נשמרה, נרשמה ביומן, ותצוגה מקדימה מחזירה קובץ Word');
}

let draftIdForBudget;
console.log('ניסוח');
{
  const { draftId } = await call('requestDraft', { orgId, caseId, instructions: 'ערר על החלטת שחרור, בדיקה' }, adminToken);
  draftIdForBudget = draftId;
  const ref = getFirestore().doc(`orgs/${orgId}/cases/${caseId}/drafts/${draftId}`);
  let d = {};
  for (let i = 0; i < 40 && d.status !== 'ready' && d.status !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    d = (await ref.get()).data() ?? {};
  }
  assert.equal(d.status, 'ready', JSON.stringify(d));
  assert.equal(d.review?.done, true, 'הטיוטה עברה סבב ביקורת');
  assert.equal(d.stage, undefined);
  const [exists] = await getStorage().bucket().file(d.docxPath).exists();
  assert.ok(exists);
  const [docxBuf] = await getStorage().bucket().file(d.docxPath).download();
  const tZip = await JSZip.loadAsync(docxBuf);
  const headers = await Promise.all(Object.keys(tZip.files).filter((n) => /^word\/header\d*\.xml$/.test(n)).map((n) => tZip.file(n).async('string')));
  assert.ok(headers.join('').includes('משרד בדיקה מעודכן'), 'הטיוטה נבנתה לפי תבנית הארגון');
  console.log('  ✓ טיוטה נוצרה וקובץ Word נשמר, לפי תבנית הארגון');
  const law = await getFirestore().collection(`orgs/${orgId}/cases/${caseId}/caselaw`).get();
  assert.equal(law.size, 1);
  console.log('  ✓ ההפניות נשמרו בלשונית פסיקה');

  // זיהוי סוג המסמך מתוך התיאור
  const text = 'צריך להגיש הודעת ערר על החלטת השחרור של המשיב מיום אתמול';
  const sug = await call('suggestDocType', { orgId, caseId, text }, adminToken);
  assert.equal(sug.category, 'הודעת ערר');
  assert.ok(sug.docType);
  await rejects(call('suggestDocType', { orgId, caseId: 'nope', text }, adminToken), 'PERMISSION_DENIED', 'זיהוי סוג רק למי שיש לו גישה לתיק');
  await rejects(call('requestDraft', { orgId, caseId, instructions: 'קצר' }, adminToken), 'INVALID_ARGUMENT', 'בלי תיאור אין ניסוח');
  await rejects(call('requestDraft', { orgId, caseId, instructions: text, targetDocId: 'x1' }, adminToken), 'INVALID_ARGUMENT', 'המסמך המרכזי חייב להיות ממסמכי המקור');
  const auto = await call('requestDraft', { orgId, caseId, instructions: text }, adminToken);
  const autoRef = getFirestore().doc(`orgs/${orgId}/cases/${caseId}/drafts/${auto.draftId}`);
  let a = {};
  for (let i = 0; i < 40 && a.status !== 'ready' && a.status !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    a = (await autoRef.get()).data() ?? {};
  }
  assert.equal(a.status, 'ready', JSON.stringify(a));
  assert.ok(a.docTypeDetected && a.docType === 'הודעת ערר');
  console.log('  ✓ סוג המסמך מזוהה אוטומטית מהתיאור');

  // עריכה של הטיוטה שנוצרה, עם סימון שינויים והערה
  await rejects(
    call('requestEdit', { orgId, caseId, source: { kind: 'draft', id: 'nope' } }, adminToken),
    'FAILED_PRECONDITION',
    'עריכה רק של קובץ Word קיים',
  );
  const { editId } = await call('requestEdit', { orgId, caseId, source: { kind: 'draft', id: draftId }, instructions: 'הגהה', mode: 'track' }, adminToken);
  const eref = getFirestore().doc(`orgs/${orgId}/cases/${caseId}/edits/${editId}`);
  let e = {};
  for (let i = 0; i < 40 && e.status !== 'ready' && e.status !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    e = (await eref.get()).data() ?? {};
  }
  assert.equal(e.status, 'ready', JSON.stringify(e));
  assert.equal(e.applied, 1, JSON.stringify(e));
  assert.equal(e.comments, 1);
  const [edited] = await getStorage().bucket().file(e.outputPath).download();
  const zip = await JSZip.loadAsync(edited);
  const docXml = await zip.file('word/document.xml').async('string');
  assert.ok(docXml.includes('<w:ins ') && docXml.includes('<w:commentReference'));
  console.log('  ✓ עריכה עם סימון שינויים והערה בשוליים');
  await call('recordAccess', { orgId, caseId, action: 'edit.downloaded', targetId: editId }, adminToken);
  await call('recordAccess', { orgId, caseId, action: 'case.viewed' }, adminToken);
  await call('recordAccess', { orgId, caseId, action: 'case.viewed' }, adminToken);
  await rejects(
    call('recordAccess', { orgId, caseId, action: 'document.downloaded', targetId: 'nope' }, adminToken),
    'NOT_FOUND',
    'אי אפשר לרשום הורדה של מסמך שלא קיים',
  );
  await rejects(call('recordAccess', { orgId, caseId, action: 'org.created' }, adminToken), 'INVALID_ARGUMENT', 'הלקוח לא רושם פעולות הרשאה');
  await rejects(
    call('recordAccess', { orgId, caseId, action: 'case.viewed', targetId: 'random1' }, adminToken),
    'INVALID_ARGUMENT',
    'צפייה בתיק לא מקבלת מזהה שרירותי',
  );
  await rejects(
    call('recordAccess', { orgId, caseId: 'otherCase', action: 'case.viewed' }, adminToken),
    'PERMISSION_DENIED',
    'אין רישום בתיק בלי גישה אליו',
  );
  await eref.delete();
  let still = true;
  for (let i = 0; i < 30 && still; i++) {
    await new Promise((r) => setTimeout(r, 500));
    [still] = await getStorage().bucket().file(e.outputPath).exists();
  }
  assert.ok(!still);
  console.log('  ✓ מחיקת עריכה מוחקת את הקובץ');
}

console.log('טלגרם');
{
  // שרת טלגרם מדומה: שומר מה שהבוט שלח, ומגיש קבצים להורדה
  const sent = [];
  const files = {};
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const file = /^\/file\/bot[^/]+\/(.+)$/.exec(req.url);
    if (file) return void res.end(files[decodeURIComponent(file[1])]);
    const method = req.url.split('/').pop();
    let result = true;
    if (method === 'getFile') result = { file_path: JSON.parse(body).file_id };
    else if (method === 'getMe') result = { username: 'lawtics_test_bot' };
    else if (method === 'sendDocument') {
      const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
      const doc = form.get('document');
      sent.push({ method, chatId: form.get('chat_id'), text: form.get('caption'), fileName: doc.name, file: Buffer.from(await doc.arrayBuffer()) });
    } else {
      const d = JSON.parse(body);
      sent.push({ method, chatId: String(d.chat_id ?? ''), text: d.text ?? '', buttons: (d.reply_markup?.inline_keyboard ?? []).flat(), data: d });
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result }));
  });
  await new Promise((r) => server.listen(9797, '127.0.0.1', r));

  const secret = createHmac('sha256', 'emulator').update('lawtics-telegram-webhook').digest('hex');
  let updateId = 1000;
  const push = async (update, s = secret) =>
    (await fetch(`${FN}/telegramWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': s }, body: JSON.stringify(update) })).status;
  const who = (id) => ({ from: { id, first_name: 'דנה' }, chat: { id, type: 'private' } });
  const say = (id, text) => push({ update_id: ++updateId, message: { ...who(id), text } });
  const press = (id, data) => push({ update_id: ++updateId, callback_query: { id: 'q', from: who(id).from, data, message: who(id) } });
  const upload = (id, name, buf, caption) => {
    files[name] = buf;
    return push({ update_id: ++updateId, message: { ...who(id), caption, document: { file_id: name, file_name: name, file_size: buf.length } } });
  };
  /** מחכה להודעה חדשה של הבוט שמתאימה לתנאי, ומוחקת את כל מה שלפניה */
  const until = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      const at = sent.findIndex((m) => m.method.startsWith('send') && test(m));
      if (at >= 0) return sent.splice(0, at + 1).at(-1);
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.fail(`${label}: הבוט לא ענה. התקבל: ${JSON.stringify(sent.map((m) => m.text))}`);
  };
  const has = (t) => (m) => m.text.includes(t);
  const casePath = `orgs/${orgId}/cases/${caseId}`;
  const fdb = getFirestore();
  const DANA = 555;

  await rejects(call('createChannelLink', {}, adminToken), 'FAILED_PRECONDITION', 'אין חיבור לפני שהבוט הופעל');
  await rejects(call('adminSetTelegram', { enabled: true }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת מפעיל את הבוט');
  assert.equal((await call('adminSetTelegram', { enabled: true }, adminToken)).botUsername, 'lawtics_test_bot');
  assert.equal(sent.find((m) => m.method === 'setWebhook').data.secret_token, secret);

  const trial = { enabled: true, drafts: 1, edits: 1, documents: 2, userUsd: 3, paidUserUsd: 30, dailyUsd: 10 };
  await rejects(call('adminSetTrial', trial, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת קובע את הניסיון החינמי');
  await call('adminSetTrial', { ...trial, enabled: false }, adminToken);

  assert.equal(await push({ update_id: 1, message: { ...who(DANA), text: 'היי' } }, 'wrong'), 403);
  assert.equal((await fdb.doc('channelInbox/telegram-1').get()).exists, false);
  await say(DANA, 'היי');
  await until(has('צריך לחבר'), 'לא מחובר');
  await say(DANA, `/start ${'x'.repeat(43)}`);
  await until(has('כבר לא בתוקף'), 'קישור מומצא');
  console.log('  ✓ סוד שגוי נדחה, ומי שלא חיבר חשבון לא מקבל כלום');

  const { url } = await call('createChannelLink', {}, lawyerToken);
  const token = new URL(url).searchParams.get('start');
  await say(DANA, `/start ${token}`);
  const terms = await until(has('lawyer@example.com'), 'תנאים, עם החשבון שאליו מתחברים');
  await say(556, `/start ${token}`);
  await until((m) => m.chatId === '556' && has('כבר לא בתוקף')(m), 'קישור משומש');
  await say(DANA, 'תכין לי ערר על ההחלטה');
  await until(has('אחריות'), 'בלי אישור התנאים לא ממשיכים');
  await press(DANA, 'terms:0000');
  await until(has('lawyer@example.com'), 'כפתור תנאים של חיבור אחר');
  await press(DANA, terms.buttons[0].callback_data);
  await until(has('אין עדיין תיק'), 'תיק לא אושר');
  assert.equal((await call('channelStatus', {}, lawyerToken)).link.name, 'דנה');
  console.log('  ✓ קישור חד-פעמי, אישור תנאים, ותיק שלא אושר לא מוצג');

  const origin = (await fdb.doc(`channelLinks/telegram-${DANA}`).get()).get('origin');
  assert.ok(origin && !origin.includes(String(DANA)));
  // קישור של משתמש אחר לא משתלט על חיבור קיים, וקישור חדש או ניתוק מבטלים קישור שלא נפתח
  const tokenOf = (r) => new URL(r.url).searchParams.get('start');
  const first = tokenOf(await call('createChannelLink', {}, adminToken));
  await say(DANA, `/start ${first}`);
  await until(has('מחובר לחשבון אחר'), 'השתלטות על חיבור');
  const second = tokenOf(await call('createChannelLink', {}, adminToken));
  await say(557, `/start ${first}`);
  await until(has('כבר לא בתוקף'), 'קישור שהוחלף');
  await call('revokeChannelLink', {}, adminToken);
  await say(557, `/start ${second}`);
  await until(has('כבר לא בתוקף'), 'קישור שבוטל');
  assert.equal((await fdb.doc(`channelLinks/telegram-${DANA}`).get()).get('uid'), lawyerUid);
  console.log('  ✓ קישור של חשבון אחר לא משתלט על חיבור קיים');

  await rejects(call('setCaseMessaging', { orgId, caseId, enabled: true }, lawyerToken), 'PERMISSION_DENIED', 'רק אחראי התיק מאשר טלגרם');
  await call('setCaseMessaging', { orgId, caseId, enabled: true }, adminToken);
  // תיק נוסף שאושר, אבל המשתמש לא שותף בו
  const { caseId: hidden } = await call('createCase', { orgId, title: 'תיק חסוי', track: 'private', caseType: 'legal' }, adminToken);
  await call('setCaseMessaging', { orgId, caseId: hidden, enabled: true }, adminToken);
  await press(DANA, `c:${orgId}:${hidden}`);
  await until(has('אין לך גישה'), 'חומה סינית');
  console.log('  ✓ חומות סיניות: תיק בלי הרשאה חסום גם בלחיצה מזויפת');

  await upload(DANA, 'תביעה.txt', Buffer.from('כתב תביעה: הנתבע חייב 5,000 ש"ח. '.repeat(5)));
  const saved = await until(has('שמרתי'), 'שמירת מסמך');
  assert.ok(saved.text.includes('מדינת ישראל'));
  const docs = await fdb.collection(`${casePath}/documents`).where('channel.origin', '==', origin).get();
  assert.equal(docs.size, 1);
  assert.equal(docs.docs[0].get('uploadedBy'), lawyerUid);
  await upload(DANA, 'virus.exe', Buffer.from('x'));
  await until(has('לא יודע לפתוח'), 'סוג קובץ אסור');

  await say(DANA, 'צריך ערר על ההחלטה לשחרר את המשיב');
  const ask = await until(has('להכין מסמך חדש?'), 'אישור לפני ניסוח');
  const go = ask.buttons.find((b) => b.callback_data.startsWith('go:')).callback_data;
  await Promise.all([press(DANA, go), press(DANA, go)]);
  const draft = await until((m) => m.method === 'sendDocument', 'טיוטה');
  assert.equal(draft.chatId, String(DANA));
  assert.ok(draft.fileName.endsWith('.docx') && draft.text.includes('אינו ייעוץ משפטי'));
  await JSZip.loadAsync(draft.file);
  const made = await fdb.collection(`${casePath}/drafts`).where('channel.origin', '==', origin).get();
  assert.equal(made.size, 1, 'לחיצה כפולה לא יוצרת שתי טיוטות');
  assert.ok(made.docs[0].get('sourceDocIds').includes(docs.docs[0].id));
  console.log('  ✓ מסמך נשמר בתיק, וטיוטה ב-Word נשלחת לצ׳אט');

  // שאלה חופשית: תשובה מתוך הטיוטה והמסמכים, ושאלת המשך שזוכרת את הקודמת
  await say(DANA, 'מטעם מי נכתבה התגובה? מטעם המבקשת או מטעם המשיב?');
  const said = await until(has('תשובה מדומה'), 'תשובה לשאלה');
assert.ok(said.text.includes('קובץ אחרון: יש') && said.text.includes('כתב תביעה') && said.text.includes('שיחה קודמת:'), said.text);
  await say(DANA, 'למה?');
  const next = await until(has('תשובה מדומה'), 'שאלת המשך');
  assert.equal(Number(/שיחה קודמת: (\d+)/.exec(next.text)[1]), Number(/שיחה קודמת: (\d+)/.exec(said.text)[1]) + 1, 'השיחה נזכרת');
  const chats = await fdb.collection(`${casePath}/channelChats`).get();
  assert.ok(chats.size === 1 && chats.docs[0].get('expireAt').toMillis() < Date.now() + 25 * 3600_000, 'השיחה נשמרת בתיק ולזמן קצר');
  assert.ok((await fdb.collection(`orgs/${orgId}/audit`).where('action', '==', 'case.asked').get()).docs.every((d) => !JSON.stringify(d.data()).includes('מטעם')), 'השאלה עצמה לא נרשמת ביומן');
  console.log('  ✓ שאלות חופשיות על הטיוטה והמסמכים');

  await say(DANA, 'תוסיף סעיף חדש על הוצאות');
  await until(has('מתקן את'), 'תיקון התחיל');
  const fixed = await until((m) => m.method === 'sendDocument', 'תיקון');
  const xml = await (await JSZip.loadAsync(fixed.file)).file('word/document.xml').async('string');
  assert.ok(xml.includes('<w:ins '));
  const audit = (await fdb.collection(`orgs/${orgId}/audit`).where('actorUid', '==', lawyerUid).get()).docs.map((d) => d.get('action'));
  for (const a of ['channel.linked', 'channel.termsAccepted', 'draft.requested', 'draft.sent', 'edit.requested', 'edit.sent']) assert.ok(audit.includes(a), a);
  console.log('  ✓ תיקון חוזר עם סימון שינויים, והכול נרשם ביומן');

  const inbox = await fdb.collection('channelInbox').get();
  assert.ok(inbox.size > 5 && inbox.docs.every((d) => d.get('text') === undefined && d.get('chatId') === undefined));
  const again = { update_id: ++updateId, message: { ...who(DANA), text: '/status' } };
  await push(again);
  await until(has('מסמכים שקראתי: 1'), 'מצב');
  assert.equal(await push(again), 200);
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!sent.some(has('מסמכים שקראתי')));
  console.log('  ✓ תוכן ההודעות לא נשאר בתור, ועדכון כפול לא מטופל פעמיים');

  // שני תיקים: קובץ שחיכה לבחירה נשמר רק בתשובה לשאלה עליו, והחלפת תיק ואז קובץ נשמרים לפי הסדר
  const { caseId: second2 } = await call('createCase', { orgId, title: 'תיק שני', track: 'private', caseType: 'legal' }, adminToken);
  await call('shareCase', { orgId, caseId: second2, uid: lawyerUid, role: 'editor' }, adminToken);
  await call('setCaseMessaging', { orgId, caseId: second2, enabled: true }, adminToken);
  const stale = { currentAt: new Date(Date.now() - 13 * 3600_000) };
  const secondDocs = () => fdb.collection(`orgs/${orgId}/cases/${second2}/documents`).get();
  await fdb.doc(`channelLinks/telegram-${DANA}`).update(stale);
  await upload(DANA, 'ממתין.txt', Buffer.from('מסמך שממתין'));
  const which = await until(has('לאיזה תיק לשמור'), 'שאלה על התיק');
  await press(DANA, `c:${orgId}:${second2}`);
  await until(has('לא נשמר'), 'בחירת תיק שלא בתשובה לשאלה');
  assert.equal((await secondDocs()).size, 0);
  await press(DANA, which.buttons.find((b) => b.callback_data.includes(second2)).callback_data);
  await until(has('עובדים על'), 'כפתור ישן בוחר תיק אבל לא שומר');
  assert.equal((await secondDocs()).size, 0);
  await fdb.doc(`channelLinks/telegram-${DANA}`).update(stale);
  await upload(DANA, 'ממתין2.txt', Buffer.from('מסמך שממתין'));
  const which2 = await until(has('לאיזה תיק לשמור'), 'שאלה שנייה');
  await press(DANA, which2.buttons.find((b) => b.callback_data.includes(second2)).callback_data);
  assert.ok((await until(has('שמרתי'), 'שמירה אחרי בחירה')).text.includes('תיק שני'));
  await press(DANA, `c:${orgId}:${caseId}`);
  await upload(DANA, 'מיד אחרי.txt', Buffer.from('מסמך'));
  assert.ok((await until(has('שמרתי'), 'קובץ מיד אחרי החלפת תיק')).text.includes('מדינת ישראל'));
  assert.equal((await secondDocs()).size, 1);
  // קובץ שנשלח בין "החלפת תיק" לבחירה לא נשמר בתיק הקודם, ושאלה חדשה מבטלת את הכפתורים של הקודמת
  const titles = async (c) => (await fdb.collection(`orgs/${orgId}/cases/${c}/documents`).get()).docs.map((d) => d.get('name'));
  await say(DANA, 'החלפת תיק');
  await until(has('באיזה תיק עובדים'), 'החלפת תיק');
  await upload(DANA, 'ראשון.txt', Buffer.from('ראשון'));
  const q1 = await until(has('לאיזה תיק לשמור'), 'שאלה על הקובץ הראשון');
  const heldAt = (await fdb.doc(`channelLinks/telegram-${DANA}`).get()).get('held');
  await fdb.doc(`channelLinks/telegram-${DANA}`).update({ held: { ...heldAt, at: new Date(Date.now() - 20_000) } });
  await upload(DANA, 'שני.txt', Buffer.from('שני'));
  const q2 = await until(has('לאיזה תיק לשמור את כולם'), 'שאלה על שני הקבצים');
  const pick = (q, c) => q.buttons.find((b) => b.callback_data.includes(c)).callback_data;
  await press(DANA, pick(q1, caseId));
  await until(has('נשלחו עוד דברים'), 'כפתור של שאלה ישנה');
  assert.ok(![...(await titles(caseId)), ...(await titles(second2))].some((n) => ['ראשון.txt', 'שני.txt'].includes(n)));
  await press(DANA, pick(q2, second2));
  await until(has('שמרתי את "שני.txt"'), 'שמירת שני הקבצים');
  assert.ok((await titles(second2)).includes('ראשון.txt') && !(await titles(caseId)).includes('ראשון.txt'));
  // ריצה שנפלה והשאירה נעילה: ההודעה הבאה מטופלת, והמשתמש מקבל הודעה
  const past = new Date(Date.now() - 1000);
  await fdb.doc(`channelLocks/telegram-${DANA}`).set({ owner: 'dead', eventId: 'x', until: past, expireAt: past });
  await say(DANA, '/status');
  await until(has('תקלה באמצע'), 'התאוששות מריצה שנפלה');
  await until(has('מסמכים שקראתי'), 'ההודעה טופלה אחרי ההתאוששות');
  // הסרת השיתוף חוסמת מיד
  await call('unshareCase', { orgId, caseId: second2, uid: lawyerUid }, adminToken);
  await press(DANA, `c:${orgId}:${second2}`);
  await until(has('אין לך גישה'), 'תיק שהשיתוף שלו הוסר');
  console.log('  ✓ קובץ לא נשמר בתיק הלא נכון, והסרת שיתוף נאכפת מיד');

  // ביטול האישור לתיק חוסם מיד
  await call('setCaseMessaging', { orgId, caseId, enabled: false }, adminToken);
  await say(DANA, 'תוסיף עוד סעיף חדש');
  await until(has('אין עדיין תיק'), 'תיק שהאישור שלו בוטל');
  await call('setCaseMessaging', { orgId, caseId, enabled: true }, adminToken);
  // חיבור שפג תוקפו
  const linkRef = fdb.doc(`channelLinks/telegram-${DANA}`);
  const { expiresAt } = (await linkRef.get()).data();
  await linkRef.update({ expiresAt: new Date(Date.now() - 1000) });
  await say(DANA, '/status');
  await until(has('לחבר מחדש'), 'חיבור שפג');
  await linkRef.update({ expiresAt });
  // החלפת סיסמה, איפוס אימות או חסימה מבטלים את החיבור
  await new Promise((r) => setTimeout(r, 1100));
  await getAuth().revokeRefreshTokens(lawyerUid);
  await say(DANA, '/status');
  await until(has('לחבר מחדש'), 'חשבון שהחיבורים שלו בוטלו');
  await rejects(call('createChannelLink', {}, lawyerToken), 'FAILED_PRECONDITION', 'כניסה שבוטלה לא יוצרת חיבור חדש');
  await call('revokeChannelLink', {}, lawyerToken);
  assert.equal((await linkRef.get()).exists, false);

  // ---------- שימוש בלי חשבון ----------
  await call('adminSetTrial', trial, adminToken);
  const ANON = 7700112233;
  const guestLink = fdb.doc(`channelLinks/telegram-${ANON}`);
  const guestButton = async () => (await until((m) => m.buttons?.[0]?.callback_data === 'guestok', 'תנאים בלי חשבון')).text;
  const start = async () => {
    await say(ANON, '/start');
    await guestButton();
    await press(ANON, 'guestok');
    await until(has('פתחתי לך תיק'), 'התחלה בלי חשבון');
    return (await guestLink.get()).data();
  };
  await upload(ANON, 'מוקדם.txt', Buffer.from('סוד'));
  const guestTerms = await guestButton();
  assert.ok(guestTerms.includes('/privacy') && !/תשלום|מחיר/.test(guestTerms));
  assert.equal((await guestLink.get()).exists, false, 'שום דבר לא נשמר לפני אישור התנאים');
  const g1 = await start();
  assert.ok(g1.uid.startsWith('guest-') && !g1.uid.includes(String(ANON)) && g1.name === '');
  // מרחב אנונימי לא נוגע בתיקים של אחרים
  await press(ANON, `c:${orgId}:${caseId}`);
  await until(has('אין לך גישה'), 'אנונימי לא מגיע לתיק של משרד');
  await upload(ANON, 'סודי-ביותר.txt', Buffer.from('כתב תביעה: הנתבע חייב 5,000 ש"ח. '.repeat(5)));
  await until(has('שמרתי'), 'מסמך אנונימי');
  // חסר המסמך שעליו עונים: שואלים לפני שמנצלים את המכסה, ומתחילים לבד כשהוא מגיע
  await say(ANON, 'צריך תגובה על עמדת המדינה בבקשה שלי');
  const confirm = await until(has('להכין מסמך חדש?'), 'אישור תגובה');
  assert.ok(confirm.text.includes('סודי-ביותר') || confirm.text.includes('עוד בקריאה'), 'המשתמש רואה אילו מסמכים יש');
  await press(ANON, confirm.buttons.find((b) => b.callback_data.startsWith('go:')).callback_data);
  const lacking = await until(has('חסר לי: עמדת המדינה'), 'בקשת המסמך החסר');
  assert.ok(lacking.buttons.some((b) => b.callback_data.startsWith('any:')));
  await press(ANON, confirm.buttons.find((b) => b.callback_data.startsWith('go:')).callback_data);
  await until(has('חסר לי: עמדת המדינה'), 'לחיצה חוזרת מקבלת את אותה תשובה');
  assert.equal((await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.drafts') ?? 0, 0, 'המכסה לא נוצלה');
  await upload(ANON, 'עמדה.txt', Buffer.from('עמדת המדינה: יש לדחות את הבקשה. '.repeat(5)));
  await until(has('התחלתי לכתוב'), 'התחלה אוטומטית אחרי שהמסמך הגיע');
  await until((m) => m.method === 'sendDocument', 'תגובה ב-Word');
  const [reply] = (await fdb.collection(`orgs/${g1.guestOrg}/cases/${g1.current.caseId}/drafts`).get()).docs;
  assert.equal(reply.get('sourcesUsed'), 2);
  const main = await fdb.doc(`orgs/${g1.guestOrg}/cases/${g1.current.caseId}/documents/${reply.get('targetDocId')}`).get();
  assert.equal(main.get('name'), 'עמדה.txt');
  const usedMsg = await until(has('המסמכים שהשתמשתי בהם'), 'באילו מסמכים השתמשתי');
  assert.equal(usedMsg.text.match(/•/g).length, 2);
  assert.ok(usedMsg.text.includes('(המסמך שעליו עניתי)'));
  await until(has('סבבי תיקונים שנשארו'), 'סוף הטיוטה הראשונה');
  // הרשימה זמינה גם אחרי שהמכסה נוצלה
  await say(ANON, 'אילו מסמכים יש לך?');
  const docsMsg = await until(has('ישמשו לכתיבה (2)'), 'רשימת המסמכים');
  assert.ok(docsMsg.text.includes('עמדה.txt') && docsMsg.text.includes('סודי-ביותר.txt') && docsMsg.text.includes('בקובץ האחרון'));

  // תיק חדש והוספת כל המסמכים אליו, הכול במילים ובכפתורים
  await say(ANON, 'תפתח תיק חדש בשם נעמת');
  const opened = await until(has('פתחתי תיק: נעמת'), 'תיק חדש במילים');
  assert.equal(opened.buttons[0].callback_data, 'm:copy');
  const newCaseId = (await guestLink.get()).get('current.caseId');
  const oldPath = `orgs/${g1.guestOrg}/cases/${g1.current.caseId}`;
  const newPath = `orgs/${g1.guestOrg}/cases/${newCaseId}`;
  const usedBefore = (await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.documents');
  await say(ANON, 'תעביר את כל המסמכים לתיק נעמת');
  const offer = await until(has('להוסיף לתיק "נעמת"'), 'אישור לפני הוספה');
  assert.ok(offer.text.includes('2 מסמכים') && offer.text.includes('התיק שלי'));
  await press(ANON, `cs:${newCaseId}:${caseId}`);
  await until(has('אין לך גישה'), 'אי אפשר למשוך מסמכים מתיק של משרד');
  const add = offer.buttons.find((b) => b.callback_data.startsWith('cg:')).callback_data;
  await guestLink.update({ 'copy.at': new Date(Date.now() - 31 * 60_000) });
  await press(ANON, add);
  await until(has('כבר לא פעיל'), 'אישור ישן לא מעתיק');
  await guestLink.update({ 'copy.at': new Date() });
  await call('adminSetUserLimits', { uid: g1.uid, drafts: null, edits: null, documents: null, monthlyUsd: null, blocked: true }, adminToken);
  await press(ANON, add);
  await until(has('הושהה'), 'משתמש מושהה לא מעתיק');
  await call('adminSetUserLimits', { uid: g1.uid, drafts: null, edits: null, documents: null, monthlyUsd: null, blocked: false }, adminToken);
  await press(ANON, add);
  await until(has('הוספתי 2 מסמכים'), 'הוספת המסמכים');
  await press(ANON, add);
  await until(has('כבר נמצאים'), 'לחיצה חוזרת לא יוצרת עותקים');
  const copies = (await fdb.collection(`${newPath}/documents`).get()).docs;
  assert.equal(copies.length, 2);
  const copyLog = (await fdb.collection(`orgs/${g1.guestOrg}/audit`).where('action', '==', 'document.copied').get()).docs.map((d) => d.get('details.targetId'));
  assert.deepEqual(copyLog.sort(), copies.map((d) => d.id).sort(), 'כל עותק נרשם ביומן');
  assert.equal((await fdb.collection(`${oldPath}/documents`).get()).size, 2, 'המקור לא השתנה');
  for (const d of copies) {
    assert.ok(d.get('status') === 'ready' && d.get('storagePath').startsWith(`${newPath}/documents/${d.id}-`) && !JSON.stringify(d.data()).includes(g1.current.caseId));
    for (const p of [d.get('storagePath'), d.get('textPath')]) assert.ok((await getStorage().bucket().file(p).exists())[0], p);
    const chunks = await fdb.collection(`${newPath}/chunks`).where('docId', '==', d.id).get();
    assert.ok(chunks.size > 0 && chunks.size === d.get('indexedChunks'));
  }
  assert.equal((await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.documents'), usedBefore, 'הוספה מתיק אחר לא מנצלת מכסה');
  await say(ANON, 'המסמכים שלי');
  const both = await until(has('ישמשו לכתיבה (2)'), 'המסמכים בתיק החדש');
  assert.ok(both.text.includes('תיק: נעמת') && both.data.reply_markup.keyboard.flat().some((b) => b.text === 'הוספה מתיק אחר'));
  // שימוש ומכסה: בכפתור, ובשורה אחת ב"מה המצב?"
  await say(ANON, 'שימוש ומכסה');
  const quota = await until(has('השימוש שלך החודש'), 'מסך השימוש');
  assert.ok(quota.text.includes(`(${usedBefore} מתוך `) && quota.text.includes('מסמכים חדשים: נוצלו 100% (1 מתוך 1)'), quota.text);
  assert.ok(!/₪|\$|תשלום|מחיר/.test(quota.text), 'בלי מחירים בתוך טלגרם');
  await say(ANON, '/status');
  await until(has('נשאר במכסה: מסמכים חדשים: 0'), 'היתרה במצב התיק');
  await say(ANON, 'עוד אפשרויות');
  assert.ok((await until(has('מה עוד אפשר'), 'תפריט נוסף')).buttons.some((b) => b.callback_data === 'm:delete'));
  await say(ANON, 'תעבור לתיק שלי');
  await until(has('עובדים על התיק: התיק שלי'), 'החלפת תיק במילים');
  await say(ANON, 'תיקון מסמך');
  await until(has('אין לי כרגע קובץ פתוח'), 'אין מה לתקן אחרי החלפת תיק');
  console.log('  ✓ תיק חדש, הוספת מסמכים מתיק אחר והחלפת תיק, במילים ובכפתורים');
  await fdb.doc(`userStats/${g1.uid}`).update({ 'trial.drafts': 0, 'trial.documents': 1 });

  // כתב בי-דין בלי צד ידוע: הבוט שואל בשיחה, ולא מציע להתחיל
  await say(ANON, 'צריך כתב בי-דין: ערר על ההחלטה');
  await until(has('את מי אתם מייצגים'), 'שאלה על הצד בשיחה');
  // לא ברור מטעם מי לכתוב: שואלים לפני שמנצלים את המכסה, ואפשר לענות במילים
  await say(ANON, 'צריך ערר על ההחלטה, מטעם אחד הצדדים');
  const gGo = (await until(has('להכין מסמך חדש?'), 'אישור ניסוח')).buttons.find((b) => b.callback_data.startsWith('go:')).callback_data;
  await press(ANON, gGo);
  const whichSide = await until(has('מטעם מי לכתוב'), 'שאלה מטעם מי');
  assert.deepEqual(whichSide.buttons.slice(0, 2).map((b) => b.text), ['המבקשת', 'המשיב']);
  assert.equal((await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.drafts'), 0, 'השאלה לא מנצלת מכסה');
  await say(ANON, 'אני מייצג את המשיב');
  await until(has('אני כותב מטעם: המשיב'), 'הצד שנבחר');
  assert.equal((await fdb.doc(oldPath).get()).get('represents'), 'המשיב', 'הצד נשמר לתיק');
  assert.ok((await until((m) => m.method === 'sendDocument', 'מסמך אנונימי ב-Word')).text.includes('נכתבה מטעם: המשיב'));
  await until(has('סבבי תיקונים שנשארו: 1'), 'כמה נשאר');
  await say(ANON, 'תוסיף סעיף חדש על הוצאות');
  await until((m) => m.method === 'sendDocument', 'תיקון אנונימי');
  await until(has('סבבי התיקונים בלי חשבון נוצלו'), 'סוף התיקונים');
  await say(ANON, 'תוסיף עוד סעיף חדש');
  const upsell = await until(has('בלי חשבון נוצל'), 'מכסה שנגמרה');
  assert.equal(upsell.buttons[0].callback_data, 'join');
  assert.ok(!/תשלום|מחיר|₪/.test(upsell.text));
  console.log('  ✓ בלי חשבון: תנאים קודם, מסמך ותיקון, ואז הצעה לפתוח חשבון');

  // מחיקה: הכול נעלם, והתחלה מחדש לא מחדשת את הניסיון
  await say(ANON, '/delete');
  const del = await until(has('למחוק את כל'), 'אישור מחיקה');
  await press(ANON, 'del:other');
  await press(ANON, 'keep');
  await until(has('לא מחקתי'), 'ביטול מחיקה');
  assert.equal((await guestLink.get()).exists, true);
  await press(ANON, del.buttons[0].callback_data);
  await until(has('מחקתי את כל'), 'מחיקה');
  assert.equal((await fdb.collection(`orgs/${g1.guestOrg}/cases`).listDocuments()).length, 0);
  assert.equal((await getStorage().bucket().getFiles({ prefix: `orgs/${g1.guestOrg}/` }))[0].length, 0);
  const g2 = await start();
  assert.equal(g2.uid, g1.uid);
  assert.notEqual(g2.guestOrg, g1.guestOrg);
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  await until(has('בלי חשבון נוצל'), 'מחיקה לא מחדשת את הניסיון');
  console.log('  ✓ מחיקה מוחקת הכול, והתחלה מחדש לא מחדשת את המכסה');
  // בתחילת חודש המכסה מתאפסת
  const g1Stats = fdb.doc(`userStats/${g1.uid}`);
  const thisMonth = (await g1Stats.get()).get('trialMonth');
  assert.equal(thisMonth, new Date().toISOString().slice(0, 7));
  await g1Stats.update({ trialMonth: '2020-01' });
  await say(ANON, '/usage');
  assert.ok((await until(has('השימוש שלך החודש'), 'מכסה בחודש חדש')).text.includes('מסמכים חדשים: נוצלו 0% (0 מתוך 1)'));
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  await until(has('להכין מסמך חדש?'), 'אפשר שוב להכין מסמך');
  await g1Stats.update({ trialMonth: thisMonth });
  console.log('  ✓ המכסה מתאפסת בתחילת חודש');

  // מסך המנהל: תעבורה בלבד
  await rejects(call('adminTraffic', {}, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת רואה פעילות');
  await rejects(call('adminUserTraffic', { uid: g1.uid }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת רואה פעילות של משתמש');
  const limits = { drafts: null, edits: null, documents: null, monthlyUsd: null, blocked: false };
  await rejects(call('adminSetUserLimits', { uid: lawyerUid, ...limits, drafts: 99 }, lawyerToken), 'PERMISSION_DENIED', 'משתמש לא קובע לעצמו מכסה');
  await rejects(call('adminEndTrial', { uid: lawyerUid }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת מסיים ניסיון');
  await upload(ANON, 'סודי-ביותר.txt', Buffer.from('תוכן סודי מאוד'));
  await until(has('שמרתי'), 'מסמך שני');
  const traffic = await call('adminTraffic', {}, adminToken);
  const row = traffic.users.find((u) => u.uid === g1.uid);
  assert.deepEqual([row.guest, row.email, row.used], [true, null, { drafts: 1, edits: 1, documents: 2 }]);
  assert.ok(traffic.users.some((u) => u.uid === lawyerUid && u.email === 'lawyer@example.com' && u.total.drafts >= 1));
  const mine = await call('adminUserTraffic', { uid: g1.uid }, adminToken);
  assert.equal(mine.files.length, 1);
  assert.ok(mine.files[0].type.includes('text/plain') && mine.files[0].size > 0);
  assert.deepEqual([...new Set(mine.events.flatMap((e) => Object.keys(e)))].sort(), ['action', 'at']);
  const seen = JSON.stringify([traffic, mine, await call('adminUserTraffic', { uid: lawyerUid }, adminToken)]);
  for (const x of ['סודי', '.txt', 'התיק שלי', 'מדינת ישראל', 'כתב תביעה', String(ANON), g2.guestOrg]) assert.ok(!seen.includes(x), `דליפה למסך המנהל: ${x}`);
  assert.ok(!(await call('adminListOrgs', {}, adminToken)).orgs.some((o) => o.id === g2.guestOrg));
  console.log('  ✓ מסך המנהל מקבל מספרים ותאריכים, בלי שמות ותוכן');

  // מכסה אישית נאכפת מיד, גם אצל אנונימי וגם אצל משתמש רשום באתר
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, blocked: true }, adminToken);
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  await until(has('הושהה'), 'השהיה');
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, drafts: 2 }, adminToken);
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  await until(has('להכין מסמך חדש?'), 'מכסה שהוגדלה');
  // הצד נזכר מהפעם הקודמת ומוצג, ומסמך שיצא לטובת הצד השני לא נמסר ולא נספר
  await say(ANON, 'אני מייצג את המשיב');
  await until(has('נרשם: המשיב'), 'רישום הצד');
  const drafted = (await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.drafts');
  await say(ANON, 'צריך כתב בי-דין: ערר, צד הפוך');
  const mineOffer = await until(has('להכין מסמך חדש?'), 'הצעה עם הצד');
  assert.ok(mineOffer.text.includes('מטעם: המשיב'));
  // תיקון הצד מבטל את ההצעה הישנה, כדי שהכפתור שלה לא יתחיל מסמך מטעם הצד הלא נכון
  await say(ANON, 'אני מייצג את המבקשת');
  await until(has('נרשם: המבקשת'), 'תיקון הצד');
  await press(ANON, mineOffer.buttons.find((b) => b.callback_data.startsWith('go:')).callback_data);
  await until(has('כבר לא פעיל'), 'ההצעה הישנה בוטלה');
  await say(ANON, 'צריך כתב בי-דין: ערר, צד הפוך');
  const fixedOffer = await until(has('מטעם: המבקשת'), 'הצעה מטעם הצד הנכון');
  await press(ANON, fixedOffer.buttons.find((b) => b.callback_data.startsWith('go:')).callback_data);
  await until(has('לטובת הצד הלא נכון'), 'מסמך לטובת הצד השני');
  assert.equal((await fdb.doc(`userStats/${g1.uid}`).get()).get('trial.drafts'), drafted, 'לא נספר');
  // תקרת העלות: ההודעה אומרת מתי באמת אפשר להמשיך
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, drafts: 2, monthlyUsd: 0 }, adminToken);
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  assert.ok(!(await until(has('לחודש הזה נוצל'), 'תקרה חודשית')).text.includes('מחר'));
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, drafts: 2 }, adminToken);
  await call('adminSetTrial', { ...trial, dailyUsd: 0 }, adminToken);
  await say(ANON, 'צריך ערר על ההחלטה לשחרר את המשיב');
  await until(has('לנסות שוב מחר'), 'תקרה יומית משותפת');
  assert.equal(typeof (await call('adminTraffic', {}, adminToken)).trialTodayUsd, 'number');
  await call('adminSetTrial', trial, adminToken);
  await call('adminSetUserLimits', { uid: adminUid, ...limits, drafts: 0 }, adminToken);
  await rejects(call('requestDraft', { orgId, caseId, instructions: 'ערר על החלטת שחרור, בדיקת מכסה' }, adminToken), 'RESOURCE_EXHAUSTED', 'מכסה אישית נאכפת גם באתר');
  await call('adminSetUserLimits', { uid: adminUid, ...limits }, adminToken);

  // מעבר לחשבון, עם המסמכים
  const tokenFor = async (r) => new URL(r.url).searchParams.get('start');
  await call('createChannelLink', {}, adminToken).then(tokenFor).then((t) => say(ANON, `/start ${t}`));
  await until(has('מסמכים ששמרת בלי חשבון'), 'קישור לא מוחק מסמכים אנונימיים');
  await press(ANON, 'join');
  await until(has('כתובת המייל'), 'בקשת מייל');
  await say(ANON, 'לא@');
  await until(has('לא נראית כתובת'), 'מייל לא תקין');
  await say(ANON, 'anon@example.com');
  await until(has('שלחתי קוד'), 'קוד למייל');
  const mailed = (await fdb.doc('emulatorMail/last').get()).data();
  assert.equal(mailed.to, 'anon@example.com');
  assert.equal((await idt('v1/accounts:signUp', { email: 'anon@example.com', password: 'password123456' })).status !== 200, true, 'בלי הקוד אין הרשמה');
  const code = /\d{6}/.exec(mailed.text)[0];
  await say(ANON, code === '000000' ? '111111' : '000000');
  await until(has('הקוד לא נכון'), 'קוד שגוי');
  await say(ANON, code);
  const joinUrl = /https?:\/\/\S+/.exec((await until(has('פותחים את החשבון'), 'קישור הרשמה')).text)[0];
  const joinToken = new URL(joinUrl).searchParams.get('token');
  await rejects(call('acceptInvite', { token: joinToken }, adminToken), 'PERMISSION_DENIED', 'מייל אחר לא מקבל את המסמכים');
  const anonUid = await signupWithMfa('anon@example.com');
  const anonToken = await login('anon@example.com');
  await rejects(call('adminGetOrg', { orgId: g2.guestOrg }, adminToken), 'NOT_FOUND', 'מנהל המערכת לא פותח מרחב אנונימי');
  // נרשם ועוד לא קיבל את ההזמנה: נחשב בניסיון, ולא משתמש חופשי
  assert.equal(await readDoc('globalLibrary/none', anonToken), 403, 'רשום בלי ארגון לא קורא את הספרייה הכללית');
  await rejects(call('proposeGlobalExample', { kind: 'personal', exampleId: 'x' }, anonToken), 'FAILED_PRECONDITION', 'רשום בלי ארגון לא תורם לספרייה');
  // מעבר נחסם כשהמשתמש מושהה, כשמסמך עוד בהכנה, או כשהתחילה מחיקה
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, blocked: true }, adminToken);
  await rejects(call('acceptInvite', { token: joinToken }, anonToken), 'FAILED_PRECONDITION', 'השהיה לא נעקפת בפתיחת חשבון');
  await call('adminSetUserLimits', { uid: g1.uid, ...limits, drafts: 1 }, adminToken);
  const [guestCase] = (await fdb.collection(`orgs/${g2.guestOrg}/cases`).get()).docs;
  const busyDraft = guestCase.ref.collection('edits').doc('busy');
  await busyDraft.set({ status: 'queued', createdAt: new Date(), createdBy: g1.uid });
  // הטריגר האמיתי רץ על הרשומה ונכשל. מחכים לו, כדי שלא ישנה את המצב באמצע הבדיקה
  for (let i = 0; i < 50 && (await busyDraft.get()).get('status') !== 'failed'; i++) await new Promise((x) => setTimeout(x, 200));
  await busyDraft.update({ status: 'processing' });
  await rejects(call('acceptInvite', { token: joinToken }, anonToken), 'FAILED_PRECONDITION', 'אין מעבר באמצע הכנת מסמך');
  await busyDraft.delete();
  await fdb.doc(`guestDeletions/${g2.guestOrg}`).set({ at: new Date() });
  await rejects(call('acceptInvite', { token: joinToken }, anonToken), 'FAILED_PRECONDITION', 'אין מעבר אחרי שהתחילה מחיקה');
  await fdb.doc(`guestDeletions/${g2.guestOrg}`).delete();
  const claim = await call('acceptInvite', { token: joinToken }, anonToken);
  assert.deepEqual([claim.orgId, claim.fromBot], [g2.guestOrg, true]);
  await until(has('עברו לחשבון'), 'הודעה בצ׳אט על המעבר');
  assert.equal((await guestLink.get()).exists, false);
  const [moved] = (await fdb.collection(`orgs/${g2.guestOrg}/cases`).get()).docs;
  assert.deepEqual((await moved.ref.collection('access').get()).docs.map((d) => [d.id, d.get('role')]), [[anonUid, 'owner']]);
  assert.equal(await readDoc(moved.ref.path, anonToken), 200);
  assert.equal(await readDoc(moved.ref.path, adminToken), 403, 'מנהל המערכת לא רואה את התיק');
  await rejects(call('inviteMember', { orgId: g2.guestOrg, email: 'friend@example.com', role: 'editor' }, anonToken), 'FAILED_PRECONDITION', 'בניסיון לא מזמינים משתמשים');
  await rejects(call('requestDraft', { orgId: g2.guestOrg, caseId: moved.id, instructions: 'ערר על החלטת שחרור, אחרי הניסיון' }, anonToken), 'RESOURCE_EXHAUSTED', 'הניסיון לא מתחדש בהרשמה');
  assert.equal((await fdb.doc(`userLimits/${anonUid}`).get()).get('drafts'), 1, 'המכסה שנקבעה עוברת לחשבון');
  const moveAudit = (await fdb.collection(`orgs/${g2.guestOrg}/audit`).get()).docs.map((d) => d.get('action'));
  for (const a of ['member.invited', 'guest.claimed', 'case.shared', 'member.joined']) assert.ok(moveAudit.includes(a), a);
  // קובץ מעבר למכסה לא מעובד, גם לא בעיבוד חוזר
  const over = moved.ref.collection('documents').doc('over');
  await over.set({ name: 'o.txt', storagePath: `${over.path}-o.txt`, contentType: 'text/plain', size: 3, status: 'uploaded', uploadedBy: anonUid });
  for (let i = 0; i < 50 && (await over.get()).get('status') !== 'failed'; i++) await new Promise((x) => setTimeout(x, 300));
  assert.equal((await over.get()).get('processingError'), 'user-quota');
  await rejects(call('reprocessDocument', { orgId: g2.guestOrg, caseId: moved.id, docId: 'over' }, anonToken), 'RESOURCE_EXHAUSTED', 'עיבוד חוזר לא עוקף את מכסת הקבצים');
  assert.equal(await readDoc('globalLibrary/none', anonToken), 403, 'בניסיון אין גישה לספרייה הכללית');
  // אותו צ'אט לא פותח ניסיון נוסף
  await say(ANON, '/start');
  await until(has('כבר עברו לחשבון'), 'ניסיון אחד לכל שיחה');
  await press(ANON, 'guestok');
  await until(has('כבר עברו לחשבון'), 'גם לא בלחיצה על כפתור ישן');
  assert.equal((await guestLink.get()).exists, false);
  await call('adminSetUserLimits', { uid: anonUid, ...limits }, adminToken);
  // ---------- תשלום ----------
  const pay = async (event, secret = 'emulator') =>
    (await fetch(`${FN}/paymentWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-emulator-secret': secret }, body: JSON.stringify(event) })).status;
  const planOf = (name, priceIls, drafts) => ({ name, priceIls, drafts, edits: 1, documents: 0 });
  await rejects(call('adminSetPlans', { pack: planOf('חבילה', 1, 99), monthly: planOf('מנוי', 1, 99) }, anonToken), 'PERMISSION_DENIED', 'רק מנהל מערכת קובע מחירים');
  await rejects(call('startCheckout', { planId: 'pack' }, anonToken), 'FAILED_PRECONDITION', 'תוכנית בלי מחיר לא נמכרת');
  await call('adminSetPlans', { pack: planOf('חבילה', 49.9, 1), monthly: planOf('מנוי', 99, 2) }, adminToken);
  await rejects(call('startCheckout', { planId: 'pack' }, lawyerToken), 'FAILED_PRECONDITION', 'חבר במשרד רגיל לא משלם');
  const left = async () => (await call('billingStatus', {}, anonToken)).left.drafts;
  const buy = async (planId) => (await call('startCheckout', { planId }, anonToken)).url.split('/').pop();
  assert.equal(await left(), 0);
  const p1 = await buy('pack');
  assert.equal(await left(), 0, 'פתיחת תשלום לא מוסיפה יתרה');
  assert.equal(await pay({ kind: 'paid', paymentId: p1, chargeId: 'c1', amountIls: 49.9 }, 'wrong'), 403);
  assert.equal(await left(), 0, 'הודעה מזויפת לא מוסיפה יתרה');
  const paid = { kind: 'paid', paymentId: p1, chargeId: 'c1', amountIls: 49.9 };
  await Promise.all([pay(paid), pay(paid)]);
  await pay(paid);
  assert.equal(await left(), 1, 'הודעה כפולה נספרת פעם אחת');
  await pay({ kind: 'paid', paymentId: await buy('pack'), chargeId: 'c2', amountIls: 1 });
  assert.equal(await left(), 1, 'סכום שונה לא מוסיף יתרה');
  // החזר שמגיע לפני הודעת החיוב, ותשלום שני באותו דף
  const early = await buy('pack');
  assert.equal(await pay({ kind: 'refunded', chargeId: 'c0' }), 200);
  await pay({ kind: 'paid', paymentId: early, chargeId: 'c0', amountIls: 49.9 });
  assert.equal(await left(), 1, 'החזר מוקדם לא משאיר יתרה');
  assert.equal(await pay({ kind: 'paid', paymentId: 'nope', chargeId: 'c9', amountIls: 49.9 }), 500, 'חיוב לא מוכר נשלח שוב');
  assert.ok((await call('requestDraft', { orgId: g2.guestOrg, caseId: moved.id, instructions: 'ערר על החלטת שחרור, אחרי תשלום' }, anonToken)).draftId);
  assert.equal(await left(), 0);
  const payerStats = fdb.doc(`userStats/${anonUid}`);
  const paidMonth = (await payerStats.get()).get('trialMonth');
  await payerStats.update({ trialMonth: '2020-01' });
  assert.equal(await left(), 1, 'בחודש חדש חוזר רק החלק החינמי, ולא מה שנקנה ונוצל');
  await payerStats.update({ trialMonth: paidMonth });
  console.log('  ✓ חבילה: יתרה רק אחרי הודעה מאומתת בסכום הנכון, ופעם אחת');
  const [tab1, tab2] = [await buy('monthly'), await buy('monthly')];
  assert.equal(await pay({ kind: 'paid', paymentId: tab1, chargeId: 'c3', amountIls: 99 }), 500, 'מנוי בלי מזהה לא נרשם כחבילה');
  await pay({ kind: 'paid', paymentId: tab1, chargeId: 'c3', amountIls: 99, subscriptionRef: 's1' });
  assert.equal(await left(), 2);
  await rejects(call('startCheckout', { planId: 'monthly' }, anonToken), 'FAILED_PRECONDITION', 'אין שני מנויים במקביל');
  await rejects(call('adminEndTrial', { uid: anonUid }, adminToken), 'FAILED_PRECONDITION', 'לא מסיימים ניסיון כשיש מנוי שמחייב');
  const renewed = { kind: 'renewed', subscriptionRef: 's1', chargeId: 'c4', amountIls: 99 };
  await pay(renewed);
  await pay(renewed);
  assert.equal(await left(), 4, 'חידוש נספר פעם אחת');
  await pay({ kind: 'refunded', chargeId: 'c4' });
  await pay({ kind: 'refunded', chargeId: 'c4' });
  assert.equal(await left(), 2, 'החזר מוריד את מה שנקנה, פעם אחת');
  await pay({ kind: 'renewalFailed', subscriptionRef: 's1' });
  assert.equal((await call('billingStatus', {}, anonToken)).subscription.status, 'failed');
  // שתי לשוניות: גם המנוי השני, וגם מנוי שחויב בסכום שגוי, ניתנים לביטול ומופיעים לבדיקה
  await pay({ kind: 'paid', paymentId: tab2, chargeId: 'c5', amountIls: 98, subscriptionRef: 's2' });
  assert.equal(await left(), 2, 'סכום שגוי במנוי לא מוסיף יתרה');
  await rejects(call('adminCancelSubscription', { uid: anonUid }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת מבטל מנוי של אחר');
  await rejects(call('cancelSubscription', {}, lawyerToken), 'FAILED_PRECONDITION', 'אין מה לבטל בלי מנוי');
  await call('cancelSubscription', {}, anonToken);
  assert.deepEqual((await fdb.collection('subscriptions').get()).docs.map((d) => d.get('status')), ['canceled', 'canceled'], 'הביטול חל על כל המנויים');
  const mineNow = await call('billingStatus', {}, anonToken);
  assert.deepEqual([mineNow.subscription.status, mineNow.left.drafts, mineNow.payments.length], ['canceled', 2, 6]);
  assert.deepEqual((await call('billingStatus', {}, lawyerToken)).payments, []);
  const view = await call('adminTraffic', {}, adminToken);
  const payer = view.users.find((u) => u.uid === anonUid);
  assert.deepEqual([payer.paid, payer.subscription, payer.granted.drafts], [true, null, 3]);
  assert.deepEqual(view.review.map((x) => [x.id, x.reasons]).sort(), [['c2', ['amount']], ['c5', ['amount', 'double']]]);
  await rejects(call('adminResolvePayment', { id: 'c2' }, anonToken), 'PERMISSION_DENIED', 'רק מנהל מערכת סוגר חיוב לבדיקה');
  await call('adminResolvePayment', { id: 'c2' }, adminToken);
  // ספק שמסרב לבטל מנוי אחד לא משאיר את השני מחויב
  const [tab3, tab4] = [await buy('monthly'), await buy('monthly')];
  await pay({ kind: 'paid', paymentId: tab3, chargeId: 'c6', amountIls: 99, subscriptionRef: 'a-stuck' });
  await pay({ kind: 'paid', paymentId: tab4, chargeId: 'c7', amountIls: 99, subscriptionRef: 's4' });
  await rejects(call('cancelSubscription', {}, anonToken), 'UNAVAILABLE', 'ביטול שנכשל לא מוצג כהצלחה');
  const statusOf = async (id) => (await fdb.doc(`subscriptions/${id}`).get()).get('status');
  assert.deepEqual([await statusOf('a-stuck'), await statusOf('s4')], ['active', 'canceled']);
  await fdb.doc('subscriptions/a-stuck').update({ status: 'canceled' });
  await pay({ kind: 'refunded', chargeId: 'c6' });
  await pay({ kind: 'refunded', chargeId: 'c7' });
  // אחרי שהכול הוחזר, תקרת העלות חוזרת לזו של הניסיון
  await pay({ kind: 'refunded', chargeId: 'c1' });
  await pay({ kind: 'refunded', chargeId: 'c3' });
  const back = (await call('adminTraffic', {}, adminToken)).users.find((u) => u.uid === anonUid);
  assert.deepEqual([back.paid, back.granted.drafts], [false, 0]);
  await call('adminSetUserLimits', { uid: anonUid, ...limits, drafts: 9 }, adminToken);
  console.log('  ✓ מנוי: חידוש, החזר, כשל בחיוב וביטול');
  await call('adminEndTrial', { uid: anonUid }, adminToken);
  assert.ok((await call('requestDraft', { orgId: g2.guestOrg, caseId: moved.id, instructions: 'ערר על החלטת שחרור, אחרי הניסיון' }, anonToken)).draftId);
  console.log('  ✓ פתיחת חשבון מעבירה את המסמכים, ומנהל המערכת פותח שימוש רגיל');

  // ניסיון כבוי: אין כניסה חדשה, ומי שלא השתמש 30 יום נמחק
  const IDLE = 778;
  const idleLink = fdb.doc(`channelLinks/telegram-${IDLE}`);
  await press(IDLE, 'guestok');
  await until(has('פתחתי לך תיק'), 'שיחה אנונימית נוספת');
  await call('adminSetTrial', { ...trial, enabled: false }, adminToken);
  await say(IDLE, 'צריך ערר');
  await until(has('מושהה כרגע'), 'ניסיון כבוי');
  const g3 = (await idleLink.get()).get('guestOrg');
  const sweep = async () => {
    await fdb.doc('platformSettings/guestSweep').delete();
    await call('adminTraffic', {}, adminToken);
  };
  await sweep();
  assert.equal((await idleLink.get()).exists, true, 'מי שפעיל לא נמחק');
  await idleLink.update({ guestActiveAt: new Date(Date.now() - 31 * 86_400_000) });
  // רשומת מחיקה ישנה לא מוחקת ארגון רשום
  await fdb.doc(`guestDeletions/${g2.guestOrg}`).set({ at: new Date(Date.now() - 2 * 3600_000) });
  await sweep();
  assert.equal((await idleLink.get()).exists, false);
  assert.equal((await fdb.doc(`orgs/${g3}`).get()).exists, false);
  assert.equal((await fdb.doc(`orgs/${g2.guestOrg}`).get()).exists, true);
  console.log('  ✓ כיבוי הניסיון נאכף, ומרחב שלא היה בשימוש 30 יום נמחק');

  await call('adminSetTelegram', { enabled: false }, adminToken);
  sent.length = 0;
  await say(DANA, 'היי');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(sent.length, 0);
  console.log('  ✓ ביטול תיק, תפוגה, ניתוק חשבון וכיבוי הבוט נאכפים מיד');
  server.close();
}

console.log('חוברת נספחים');
{
  const casePath = `orgs/${orgId}/cases/${caseId}`;
  const src = await PDFDocument.create();
  src.addPage([595, 842]);
  src.addPage([595, 842]);
  const pdfPath = `${casePath}/documents/annex-a.pdf`;
  await getStorage().bucket().file(pdfPath).save(Buffer.from(await src.save()), { contentType: 'application/pdf' });
  const txtPath = `${casePath}/generated/text/annexB.txt`;
  await getStorage().bucket().file(txtPath).save('מכתב התראה (בדיקה) מיום 1.1.2026', { contentType: 'text/plain' });
  await getStorage().bucket().file(`${casePath}/documents/annex-b.docx`).save('x');
  // רשומות "מוכנות" בלי לעבור עיבוד
  await getFirestore().doc(`${casePath}/documents/annexA`).set({ name: 'a.pdf', storagePath: pdfPath, contentType: 'application/pdf', size: 1000, status: 'ready', uploadedBy: adminUid });
  await getFirestore().doc(`${casePath}/documents/annexB`).set({
    name: 'b.docx', storagePath: `${casePath}/documents/annex-b.docx`, textPath: txtPath, size: 10, status: 'ready', uploadedBy: adminUid,
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  // טריגר העיבוד רץ גם על הרשומות האלה; מחכים שיסיים ומחזירים אותן למצב "מוכן"
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const snaps = await Promise.all(['annexA', 'annexB'].map((d) => getFirestore().doc(`${casePath}/documents/${d}`).get()));
    if (snaps.every((x) => x.get('processedAt') || x.get('processingError'))) break;
  }
  for (const d of ['annexA', 'annexB']) await getFirestore().doc(`${casePath}/documents/${d}`).update({ status: 'ready', textPath: d === 'annexB' ? txtPath : FieldValue.delete() });
  const items = [{ docId: 'annexA', title: 'כתב אישום' }, { docId: 'annexB', title: 'מכתב התראה' }];

  const { caseId: otherCase } = await call('createCase', { orgId, title: 'תיק אחר', track: 'private', caseType: 'legal' }, adminToken);
  await rejects(call('buildAnnexBooklet', { orgId, caseId: otherCase, title: 'x', items }, lawyerToken), 'PERMISSION_DENIED', 'בלי שיתוף בתיק אין הפקת חוברת');
  await rejects(call('buildAnnexBooklet', { orgId, caseId: otherCase, title: 'x', items }, adminToken), 'NOT_FOUND', 'מסמך מתיק אחר לא נמצא');

  await rejects(
    call('buildAnnexBooklet', { orgId, caseId, title: 'x', items: [items[0], items[0]] }, lawyerToken),
    'INVALID_ARGUMENT',
    'אותו מסמך פעמיים נדחה',
  );
  await getFirestore().doc(`${casePath}/documents/annexC`).set({ name: 'c.pdf', storagePath: pdfPath.replace('annex-a', 'annexC-c'), contentType: 'application/pdf', size: 1, status: 'uploaded', uploadedBy: adminUid });
  await rejects(
    call('buildAnnexBooklet', { orgId, caseId, title: 'x', items: [{ docId: 'annexC', title: 'c' }] }, lawyerToken),
    'FAILED_PRECONDITION',
    'מסמך שלא עובד נדחה',
  );
  await getFirestore().doc(`${casePath}/documents/annexD`).set({ name: 'd.pdf', storagePath: `orgs/${orgId}/cases/${otherCase}/documents/x.pdf`, contentType: 'application/pdf', size: 1, status: 'ready', uploadedBy: adminUid });
  await rejects(
    call('buildAnnexBooklet', { orgId, caseId, title: 'x', items: [{ docId: 'annexD', title: 'd' }] }, lawyerToken),
    'FAILED_PRECONDITION',
    'נתיב קובץ מחוץ לתיק נדחה',
  );

  const res = await call('buildAnnexBooklet', { orgId, caseId, title: 'נספחים לבקשה', numbering: 'hebrew', items }, lawyerToken);
  // שער + תוכן + (מפריד + 2) + (מפריד + 1)
  assert.equal(res.pageCount, 7);
  const b = (await getFirestore().doc(`${casePath}/booklets/${res.bookletId}`).get()).data();
  assert.deepEqual(b.items.map((i) => [i.label, i.startPage]), [['נספח א', 3], ['נספח ב', 6]]);
  assert.equal(b.createdBy, lawyerUid);
  const [pdfBuf] = await getStorage().bucket().file(b.storagePath).download();
  assert.equal((await PDFDocument.load(pdfBuf)).getPageCount(), 7);
  const audit = await getFirestore().collection(`orgs/${orgId}/audit`).where('action', '==', 'booklet.created').get();
  assert.equal(audit.size, 1);
  console.log('  ✓ חוברת עם שער, תוכן עניינים ומספור נשמרה ונרשמה ביומן');

  await getFirestore().doc(`${casePath}/booklets/${res.bookletId}`).delete();
  let gone = false;
  for (let i = 0; i < 20 && !gone; i++) {
    await new Promise((r) => setTimeout(r, 500));
    [gone] = await getStorage().bucket().file(b.storagePath).exists().then(([e]) => [!e]);
  }
  assert.ok(gone, 'מחיקת החוברת מוחקת את הקובץ');
  console.log('  ✓ מחיקת חוברת מוחקת את הקובץ');
}

console.log('פענוח פרוטוקול');
{
  const casePath = `orgs/${orgId}/cases/${caseId}`;
  // פרוטוקול פיקטיבי, שני עמודים מופרדים בתו \f
  const text = [
    'פרוטוקול\nב"כ המאשימה: נבקש לשמוע את העד.\nב"כ הנאשם: אין התנגדות.\nהעד ישראל בדיקה, לאחר שהוזהר כחוק משיב בחקירה ראשית:\nש. מה ראית?\nת. ראיתי רכב לבן.',
    'חקירה נגדית\nש. כמה רחוק היית?\nת. עשרה מטרים.\nכב\' השופטת: תודה.',
  ].join('\f');
  const path = `${casePath}/documents/proto1-p.txt`;
  await getStorage().bucket().file(path).save(text, { contentType: 'text/plain' });
  await getFirestore().doc(`${casePath}/documents/proto1`).set({ name: 'p.txt', storagePath: path, contentType: 'text/plain', size: text.length, status: 'uploaded', uploadedBy: adminUid });
  let d = {};
  for (let i = 0; i < 40 && d.status !== 'ready' && d.status !== 'failed'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    d = (await getFirestore().doc(`${casePath}/documents/proto1`).get()).data() ?? {};
  }
  assert.equal(d.status, 'ready', JSON.stringify(d));
  assert.ok(d.protocol, 'הפרוטוקול פוענח');
  assert.deepEqual(d.protocol.witnesses, ['ישראל בדיקה']);
  const [json] = await getStorage().bucket().file(d.protocol.path).download();
  const p = JSON.parse(json.toString('utf8'));
  const cross = p.segments.find((s) => s.text.startsWith('כמה רחוק'));
  assert.equal(cross.page, 2);
  assert.equal(cross.exam, 'חקירה נגדית');
  await call('recordAccess', { orgId, caseId, action: 'protocol.viewed', targetId: 'proto1' }, adminToken);
  console.log('  ✓ פרוטוקול פוענח לדוברים, עדים ועמודים, וצפייה נרשמת ביומן');

  // חיפוש סמנטי: המסמך אונדקס בעיבוד (וקטור מדומה באמולטור)
  assert.ok(d.indexedChunks > 0, 'המסמך אונדקס לחיפוש');
  const inCase = await call('semanticSearch', { orgId, caseId, query: 'רכב לבן' }, lawyerToken);
  assert.equal(inCase.results[0]?.docId, 'proto1', JSON.stringify(inCase));
  assert.equal(inCase.results[0]?.page, 1);
  // תיק שלא שותף עם העורך, עם אותו טקסט
  const { caseId: hidden } = await call('createCase', { orgId, title: 'תיק סודי', track: 'private', caseType: 'legal' }, adminToken);
  const hPath = `orgs/${orgId}/cases/${hidden}/documents/sec1-s.txt`;
  await getStorage().bucket().file(hPath).save('ראיתי רכב לבן חונה ליד הבית', { contentType: 'text/plain' });
  await getFirestore().doc(`orgs/${orgId}/cases/${hidden}/documents/sec1`).set({ name: 's.txt', storagePath: hPath, contentType: 'text/plain', size: 30, status: 'uploaded', uploadedBy: adminUid });
  let hd = {};
  for (let i = 0; i < 40 && !hd.indexedAt; i++) {
    await new Promise((r) => setTimeout(r, 500));
    hd = (await getFirestore().doc(`orgs/${orgId}/cases/${hidden}/documents/sec1`).get()).data() ?? {};
  }
  assert.ok(hd.indexedAt, 'מסמך התיק הסודי אונדקס');
  const lawyerAll = await call('semanticSearch', { orgId, query: 'רכב לבן' }, lawyerToken);
  assert.ok(lawyerAll.results.some((r) => r.caseId === caseId));
  assert.ok(!lawyerAll.results.some((r) => r.caseId === hidden), 'חיפוש בכל התיקים לא חוצה חומה סינית');
  const adminAll = await call('semanticSearch', { orgId, query: 'רכב לבן' }, adminToken);
  assert.ok(adminAll.results.some((r) => r.caseId === hidden));
  await rejects(call('semanticSearch', { orgId, caseId: hidden, query: 'רכב' }, lawyerToken), 'PERMISSION_DENIED', 'חיפוש סמנטי בתיק שלא שותף נחסם');
  await rejects(call('indexCase', { orgId, caseId: hidden }, lawyerToken), 'PERMISSION_DENIED', 'הכנה לחיפוש בתיק שלא שותף נחסמת');
  const idx = await call('indexCase', { orgId, caseId }, lawyerToken);
  assert.equal(typeof idx.remaining, 'number');
  const searchedAudit = await getFirestore().collection(`orgs/${orgId}/audit`).where('action', '==', 'case.searched').where('actorUid', '==', lawyerUid).get();
  assert.ok(searchedAudit.docs.some((a) => Array.isArray(a.get('details.cases')) && !a.get('details.cases').includes(hidden)), 'היומן מתעד אילו תיקים נסרקו');
  console.log('  ✓ חיפוש לפי משמעות בתיק ובכל התיקים, רק בתיקים ששותפו');

  await getFirestore().doc(`${casePath}/documents/proto1`).delete();
  let gone = false;
  for (let i = 0; i < 20 && !gone; i++) {
    await new Promise((r) => setTimeout(r, 500));
    gone = !(await getStorage().bucket().file(d.protocol.path).exists())[0];
  }
  assert.ok(gone, 'מחיקת המסמך מוחקת את הפרוטוקול המפוענח');
  for (let i = 0; i < 20; i++) {
    if ((await getFirestore().collection(`${casePath}/chunks`).where('docId', '==', 'proto1').get()).empty) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok((await getFirestore().collection(`${casePath}/chunks`).where('docId', '==', 'proto1').get()).empty, 'מחיקת מסמך מוחקת את קטעי החיפוש');
  console.log('  ✓ מחיקת המסמך מוחקת את הפרוטוקול המפוענח');
}

console.log('ספריית דוגמאות');
{
  // העלאה ישירה (כמו מהלקוח), ואז העיבוד בשרת
  const path = `users/${adminUid}/examples/e1-sample.txt`;
  await getStorage().bucket().file(path).save('ערר על החלטת שחרור. העורר משה כהן, ת"ז 123456782, טלפון 054-1234567.', {
    contentType: 'text/plain',
  });
  await getFirestore().doc(`users/${adminUid}/examples/e1`).set({
    name: 'sample.txt', storagePath: path, contentType: 'text/plain', size: 70, track: 'prosecution', status: 'uploaded',
  });
  let status = '';
  for (let i = 0; i < 30 && status !== 'ready'; i++) {
    await new Promise((r) => setTimeout(r, 500));
    status = (await getFirestore().doc(`users/${adminUid}/examples/e1`).get()).get('status');
  }
  assert.equal(status, 'ready');
  console.log('  ✓ דוגמה אישית עובדה');

  await rejects(
    call('proposeGlobalExample', { kind: 'personal', exampleId: 'e1' }, lawyerToken),
    'NOT_FOUND',
    'אי אפשר לתרום דוגמה של משתמש אחר',
  );
  const { id } = await call('proposeGlobalExample', { kind: 'personal', exampleId: 'e1' }, adminToken);
  const sub = (await getFirestore().doc(`globalSubmissions/${id}`).get()).data();
  assert.ok(!sub.redactedText.includes('123456782') && !sub.redactedText.includes('054-1234567'));
  console.log('  ✓ השחרה אוטומטית של ת"ז וטלפון');

  await rejects(
    call('confirmGlobalSubmission', { id, title: 'ערר', text: sub.redactedText + ' טלפון נוסף 03-1234567 '.repeat(3) }, adminToken),
    'FAILED_PRECONDITION',
    'שליחה עם פרט מזהה שנשאר נחסמת',
  );
  await call('confirmGlobalSubmission', { id, title: 'ערר על החלטת שחרור', text: sub.redactedText.replace('משה כהן', '[שם]').padEnd(60, ' ') }, adminToken);
  await rejects(call('reviewGlobalSubmission', { id, approve: true }, lawyerToken), 'PERMISSION_DENIED', 'רק מנהל מערכת מאשר פרסום');
  const { globalId } = await call('reviewGlobalSubmission', { id, approve: true }, adminToken);
  assert.equal(await readDoc(`globalLibrary/${globalId}/content/text`, lawyerToken), 200);
  console.log('  ✓ אחרי אישור, הדוגמה גלויה לכל משתמש מחובר');
}

console.log('ניהול חברים');
await rejects(
  call('updateMember', { orgId, uid: adminUid, role: 'partner' }, adminToken),
  'FAILED_PRECONDITION',
  'אי אפשר להוריד את המנהל האחרון',
);
await call('updateMember', { orgId, uid: lawyerUid, status: 'suspended' }, adminToken);
assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, lawyerToken), 403);
console.log('  ✓ משתמש מושעה מאבד גישה מיד');

const audit = await fetch(`${FS}/orgs/${orgId}/audit?pageSize=300`, { headers: { authorization: `Bearer ${adminToken}` } }).then((r) =>
  r.json(),
);
const actions = audit.documents.map((d) => d.fields.action.stringValue);
for (const a of ['case.created', 'case.shared', 'member.invited', 'member.joined', 'member.suspended', 'org.created', 'draft.requested', 'edit.requested', 'edit.downloaded']) {
  assert.ok(actions.includes(a), `missing ${a}`);
}
assert.equal(actions.filter((a) => a === 'case.viewed').length, 1, 'צפיות חוזרות מאוחדות');
console.log('  ✓ יומן הפעולות תיעד את כל הפעולות');

console.log('ניהול מערכת');
await rejects(call('adminListOrgs', {}, lawyerToken), 'PERMISSION_DENIED', 'משתמש רגיל לא רואה את ניהול המערכת');
await rejects(call('adminFindUser', { email: 'admin@example.com' }, lawyerToken), 'PERMISSION_DENIED', 'משתמש רגיל לא מחפש משתמשים');
{
  const { orgs } = await call('adminListOrgs', {}, adminToken);
  const row = orgs.find((o) => o.id === orgId);
  assert.ok(row && row.members >= 2 && row.cases >= 1 && row.usage['draft.requested'] >= 1);
  assert.equal(row.status, 'active');
  console.log('  ✓ רשימת ארגונים עם ספירות ושימוש');

  const detail = await call('adminGetOrg', { orgId }, adminToken);
  assert.ok(detail.members.some((m) => m.uid === lawyerUid && m.status === 'suspended'));
  assert.ok(!JSON.stringify(detail).includes('מדינת ישראל'), 'אין תוכן תיקים בפרטי הארגון');
  await rejects(
    call('adminSetMemberRole', { orgId, uid: adminUid, role: 'editor' }, adminToken),
    'FAILED_PRECONDITION',
    'מנהל מערכת לא מוריד את מנהל הארגון האחרון',
  );

  // השעיית ארגון: כולם מאבדים גישה וההזמנות נחסמות; החזרה משחררת רק את מי שהושעה בגלל הארגון
  const inv2 = await call('inviteMember', { orgId, email: 'late@example.com', role: 'viewer' }, adminToken);
  const lateUid = await signupWithMfa('late@example.com');
  const lateToken = await login('late@example.com');
  await call('adminUpdateOrg', { orgId, status: 'suspended' }, adminToken);
  assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, adminToken), 403);
  await rejects(
    call('acceptInvite', { token: new URL(inv2.link).searchParams.get('token') }, lateToken),
    'FAILED_PRECONDITION',
    'אי אפשר להצטרף לארגון מושעה',
  );
  await rejects(call('createCase', { orgId, title: 'x', track: 'private', caseType: 'legal' }, adminToken), 'PERMISSION_DENIED', 'מנהל ארגון מושעה לא פותח תיק');
  console.log('  ✓ השעיית ארגון חוסמת את כל החברים');
  await rejects(call('updateMember', { orgId, uid: lawyerUid, status: 'active' }, adminToken), 'PERMISSION_DENIED', 'מנהל ארגון מושעה לא מחזיר חברים');
  await call('adminUpdateOrg', { orgId, status: 'active', name: 'משרד בדיקה מעודכן' }, adminToken);
  assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, adminToken), 200);
  assert.equal(await readDoc(`orgs/${orgId}/cases/${caseId}`, lawyerToken), 403);
  console.log('  ✓ החזרה לפעילות לא משחררת משתמש שהושעה בנפרד');

  const { user } = await call('adminFindUser', { email: 'Lawyer@Example.com' }, adminToken);
  assert.equal(user.uid, lawyerUid);
  assert.ok(user.mfaFactors.length === 1 && user.memberships.some((m) => m.orgId === orgId));
  assert.equal((await call('adminFindUser', { email: 'nobody@example.com' }, adminToken)).user, null);
  await rejects(call('adminUpdateUser', { uid: adminUid, disabled: true }, adminToken), 'FAILED_PRECONDITION', 'מנהל מערכת לא חוסם את עצמו');
  await call('adminUpdateUser', { uid: lawyerUid, resetMfa: true, disabled: true }, adminToken);
  const after = (await call('adminFindUser', { email: 'lawyer@example.com' }, adminToken)).user;
  assert.ok(after.disabled && after.mfaFactors.length === 0);
  // מנהל מערכת שההרשאה שלו בוטלה נחסם מיד, גם עם טוקן שעדיין בתוקף
  await call('adminUpdateUser', { uid: lateUid, platformAdmin: true }, adminToken);
  const lateAdminToken = await login('late@example.com');
  assert.ok((await call('adminListOrgs', {}, lateAdminToken)).orgs.length >= 1);
  await rejects(call('adminUpdateUser', { uid: adminUid, disabled: true }, lateAdminToken), 'FAILED_PRECONDITION', 'אי אפשר לחסום מנהל מערכת אחר');
  await call('adminUpdateUser', { uid: lateUid, platformAdmin: false }, adminToken);
  await rejects(call('adminListOrgs', {}, lateAdminToken), 'PERMISSION_DENIED', 'הרשאה שבוטלה נחסמת מיד');
  const log = await getFirestore().collection('platformAudit').get();
  const pa = log.docs.map((d) => d.get('action'));
  assert.ok(pa.includes('org.updated') && pa.includes('user.updated'));
  assert.ok(log.docs.filter((d) => d.get('action') === 'user.updated').every((d) => d.get('status') === 'done'));
  console.log('  ✓ חיפוש משתמש, חסימה ואיפוס אימות נרשמים ביומן המערכת');

  // שימוש ועלויות: רק מנהל מערכת, ותקרה חוסמת פעולות שעולות כסף
  await rejects(call('adminUsage', {}, lateAdminToken), 'PERMISSION_DENIED', 'רק מנהל מערכת רואה עלויות');
  const month = new Date().toISOString().slice(0, 7);
  await getFirestore().doc(`usage/${month}/orgs/${orgId}`).set({ costUsd: 12.5, calls: 3, ocrPages: 0 }, { merge: true });
  await getFirestore().doc(`usage/${month}`).set({ costUsd: 12.5, calls: 3, ocrPages: 0 }, { merge: true });
  const rep = await call('adminUsage', { month }, adminToken);
  assert.ok(rep.total.costUsd >= 12.5 && rep.orgs.some((o) => o.orgId === orgId && o.costUsd >= 12.5));
  await call('adminUpdateOrg', { orgId, monthlyBudgetUsd: 10 }, adminToken);
  await rejects(
    call('requestDraft', { orgId, caseId, instructions: 'ערר על החלטת שחרור, בדיקת תקרה' }, adminToken),
    'RESOURCE_EXHAUSTED',
    'ארגון מעל התקרה החודשית לא מנסח',
  );
  await call('adminUpdateOrg', { orgId, monthlyBudgetUsd: null }, adminToken);
  await call('adminSetLimits', { globalMonthlyUsd: 5, defaultOrgMonthlyUsd: null, defaultUserMonthlyUsd: null }, adminToken);
  await rejects(call('reprocessDocument', { orgId, caseId, docId: 'nope' }, adminToken), 'NOT_FOUND', 'מסמך שלא קיים');
  await rejects(
    call('requestEdit', { orgId, caseId, source: { kind: 'draft', id: draftIdForBudget }, instructions: 'הגהה', mode: 'track' }, adminToken),
    'RESOURCE_EXHAUSTED',
    'מעל תקרת המערכת אין עריכה',
  );
  await call('adminSetLimits', { globalMonthlyUsd: null, defaultOrgMonthlyUsd: null, defaultUserMonthlyUsd: null }, adminToken);
  assert.equal((await call('adminUsage', { month }, adminToken)).limits.globalMonthlyUsd, null);
  console.log('  ✓ דוח שימוש, תקרה לארגון ותקרה למערכת');

  // ספק המודלים: ברירת מחדל Vertex, רק מנהל מערכת מחליף, ערך לא חוקי נדחה
  assert.equal((await call('adminUsage', { month }, adminToken)).provider, 'vertex');
  await rejects(call('adminSetProvider', { provider: 'anthropic' }, lateAdminToken), 'PERMISSION_DENIED', 'רק מנהל מערכת מחליף ספק');
  await rejects(call('adminSetProvider', { provider: 'openai' }, adminToken), 'INVALID_ARGUMENT', 'ספק לא מוכר נדחה');
  assert.equal((await call('adminSetProvider', { provider: 'vertex' }, adminToken)).provider, 'vertex');
  const llm = await getFirestore().doc('platformSettings/llm').get();
  assert.equal(llm.get('provider'), 'vertex');
  const provAudit = await getFirestore().collection('platformAudit').where('action', '==', 'llm.provider.updated').get();
  assert.ok(provAudit.size >= 1, 'החלפת ספק נרשמת ביומן');
  console.log('  ✓ בחירת ספק המודלים');
}

console.log('\nכל הבדיקות עברו');
process.exit(0);
