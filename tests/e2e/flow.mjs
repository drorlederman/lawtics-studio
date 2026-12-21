// בדיקת זרימה מקצה לקצה מול האמולטורים (Auth, Functions, Firestore):
// הרשמה בהזמנה בלבד, אימות מייל, אימות דו-שלבי, יצירת ארגון, הזמנה, קבלת הזמנה,
// פתיחת תיק, שיתוף, חומות סיניות והשעיה.
// אמולטור ה-Auth לא תומך ב-TOTP, ולכן הבדיקה משתמשת ב-SMS כגורם השני (באמולטור בלבד).
// הרצה: npm run test:e2e
import assert from 'node:assert/strict';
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

const audit = await fetch(`${FS}/orgs/${orgId}/audit`, { headers: { authorization: `Bearer ${adminToken}` } }).then((r) =>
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
