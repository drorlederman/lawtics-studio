import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  collectionGroup,
  query,
  where,
  setDoc,
  updateDoc,
  serverTimestamp,
  deleteField,
} from 'firebase/firestore';
import { CASE, ORG, OTHER_ORG, as, createEnv, noMfa, seed, verified } from './setup';

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await createEnv();
});
afterAll(async () => {
  await env.cleanup();
});
beforeEach(async () => {
  await env.clearFirestore();
  await seed(env);
});

const fs = (uid: string, token?: Parameters<typeof as>[2]) => as(env, uid, token).firestore();
const casePath = `orgs/${ORG}/cases/${CASE}`;

describe('אימות', () => {
  it('משתמש לא מחובר לא רואה כלום', async () => {
    const db = env.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, `orgs/${ORG}`)));
    await assertFails(getDoc(doc(db, casePath)));
  });

  it('בלי אימות דו-שלבי אין גישה, גם לחבר ארגון עם הרשאה לתיק', async () => {
    const db = fs('partner', noMfa('partner@example.com'));
    await assertFails(getDoc(doc(db, `orgs/${ORG}`)));
    await assertFails(getDoc(doc(db, casePath)));
    await assertFails(getDoc(doc(db, 'users/partner')));
  });

  it('בלי מייל מאומת אין גישה', async () => {
    const db = fs('partner', {
      email: 'partner@example.com',
      email_verified: false,
      firebase: { sign_in_provider: 'password', sign_in_second_factor: 'totp' },
    } as never);
    await assertFails(getDoc(doc(db, `orgs/${ORG}`)));
  });
});

describe('משתמשים', () => {
  it('משתמש קורא ומעדכן רק את עצמו, ורק שדות מותרים', async () => {
    await assertSucceeds(getDoc(doc(fs('editor'), 'users/editor')));
    await assertFails(getDoc(doc(fs('viewer'), 'users/editor')));
    await assertSucceeds(updateDoc(doc(fs('editor'), 'users/editor'), { displayName: 'עורך' }));
    await assertFails(updateDoc(doc(fs('editor'), 'users/editor'), { orgIds: [ORG, 'org2'] }));
    await assertFails(setDoc(doc(fs('newbie'), 'users/newbie'), { orgIds: [ORG] }));
  });

  it('פרופיל סגנון פרטי למשתמש', async () => {
    await assertFails(setDoc(doc(fs('editor'), 'users/editor/styleProfile/current'), { tone: 'formal' }));
    await assertSucceeds(getDoc(doc(fs('editor'), 'users/editor/styleProfile/current')));
    await assertFails(getDoc(doc(fs('admin'), 'users/editor/styleProfile/current')));
    const sample = { name: 'a.docx', storagePath: 'users/editor/styleSamples/a.docx', contentType: 'application/pdf', size: 4, status: 'uploaded' };
    await assertSucceeds(setDoc(doc(fs('editor'), 'users/editor/styleSamples/s1'), sample));
    await assertFails(setDoc(doc(fs('editor'), 'users/editor/styleSamples/s2'), { ...sample, status: 'ready' }));
    await assertFails(setDoc(doc(fs('editor'), 'users/editor/styleSamples/s3'), { ...sample, storagePath: 'users/admin/styleSamples/a.docx' }));
    await assertFails(setDoc(doc(fs('admin'), 'users/editor/styleSamples/s4'), sample));
    await assertFails(updateDoc(doc(fs('editor'), 'users/editor/styleSamples/s1'), { status: 'ready' }));
    await assertSucceeds(deleteDoc(doc(fs('editor'), 'users/editor/styleSamples/s1')));
  });
});

describe('ארגון וחברים', () => {
  it('חבר פעיל רואה את הארגון והחברים; מושעה וזר לא', async () => {
    await assertSucceeds(getDoc(doc(fs('viewer'), `orgs/${ORG}`)));
    await assertSucceeds(getDocs(collection(fs('editor'), `orgs/${ORG}/members`)));
    await assertFails(getDoc(doc(fs('suspended'), `orgs/${ORG}`)));
    await assertFails(getDoc(doc(fs('stranger'), `orgs/${ORG}`)));
  });

  it('אי אפשר לשנות חברות או תפקיד מהלקוח, גם מנהל', async () => {
    await assertFails(setDoc(doc(fs('admin'), `orgs/${ORG}/members/x`), { role: 'admin', status: 'active' }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/members/editor`), { role: 'admin' }));
    await assertFails(setDoc(doc(fs('stranger'), `orgs/${ORG}/members/stranger`), { role: 'admin', status: 'active' }));
  });

  it('מנהל משנה שם והגדרות בלבד', async () => {
    await assertSucceeds(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { name: 'משרד חדש' }));
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { tracks: ['judicial'] }));
    await assertFails(updateDoc(doc(fs('partner'), `orgs/${ORG}`), { name: 'x' }));
  });

  it('השעיית ארגון ויומן מנהלי המערכת: שרת בלבד', async () => {
    // מנהל ארגון לא יכול להחזיר לעצמו ארגון מושעה
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { status: 'active' }));
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}/members/suspended`), { status: 'active' }));
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'platformAudit/p1'), { action: 'org.updated', actorUid: 'x' });
    });
    const padmin = fs('partner', { ...verified('partner@example.com'), platformAdmin: true });
    await assertFails(getDoc(doc(padmin, 'platformAudit/p1')));
    await assertFails(getDocs(collection(padmin, 'platformAudit')));
    await assertFails(getDoc(doc(fs('admin'), 'platformAudit/p1')));
    await assertFails(addDoc(collection(padmin, 'platformAudit'), { action: 'fake' }));
    await assertFails(deleteDoc(doc(padmin, 'platformAudit/p1')));
    // מנהל מערכת לא מקבל גישה לתיק או לארגון בזכות ה-claim
    await assertFails(getDoc(doc(padmin, `orgs/${OTHER_ORG}`)));
    // שימוש, עלויות, תקרות ומחירון: שרת בלבד (המסך קורא דרך פונקציה שבודקת מנהל מערכת)
    await assertFails(getDoc(doc(padmin, 'usage/2026-12')));
    await assertFails(getDoc(doc(padmin, 'usage/2026-12/orgs/org1')));
    await assertFails(getDoc(doc(fs('admin'), 'usage/2026-12/orgs/org1')));
    await assertFails(setDoc(doc(padmin, 'platformSettings/limits'), { globalMonthlyUsd: 1 }));
    await assertFails(getDoc(doc(padmin, 'platformSettings/pricing')));
    await assertFails(setDoc(doc(padmin, 'platformSettings/pricing'), { ocrPer1000Pages: 0 }));
    // ספק המודלים: שרת בלבד
    await assertFails(getDoc(doc(padmin, 'platformSettings/llm')));
    await assertFails(setDoc(doc(padmin, 'platformSettings/llm'), { provider: 'anthropic' }));
    await assertFails(setDoc(doc(fs('admin'), 'platformSettings/llm'), { provider: 'anthropic' }));
    await assertFails(getDoc(doc(fs('admin'), 'platformSettings/llm')));
    await assertFails(getDoc(doc(fs('editor'), 'platformSettings/llm')));
    await assertFails(setDoc(doc(fs('editor'), 'usage/2026-12/users/editor'), { costUsd: 0 }));
    await assertFails(updateDoc(doc(padmin, 'usage/2026-12'), { costUsd: 0 }));
    await assertFails(getDocs(collection(fs('editor'), 'usage/2026-12/users')));
    // מנהל ארגון לא משנה לעצמו את תקרת העלות
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { monthlyBudgetUsd: 100000 }));
  });

  it('הזמנות ויומן פעולות: מנהל קורא, אף אחד לא כותב', async () => {
    await assertSucceeds(getDoc(doc(fs('admin'), `orgs/${ORG}/invites/i1`)));
    await assertFails(getDoc(doc(fs('partner'), `orgs/${ORG}/invites/i1`)));
    await assertSucceeds(getDoc(doc(fs('admin'), `orgs/${ORG}/audit/e1`)));
    await assertFails(getDoc(doc(fs('partner'), `orgs/${ORG}/audit/e1`)));
    await assertFails(addDoc(collection(fs('admin'), `orgs/${ORG}/audit`), { action: 'fake' }));
    await assertFails(deleteDoc(doc(fs('admin'), `orgs/${ORG}/audit/e1`)));
    // מונה איחוד הצפיות של היומן: שרת בלבד
    await assertFails(getDoc(doc(fs('admin'), `orgs/${ORG}/auditThrottle/x`)));
    await assertFails(setDoc(doc(fs('admin'), `orgs/${ORG}/auditThrottle/x`), { at: 1 }));
    await assertFails(addDoc(collection(fs('admin'), 'mail'), { to: 'a@b.c' }));
  });

  it('תבנית Word: חבר פעיל קורא, אף אחד לא כותב מהלקוח (רק דרך הפונקציה)', async () => {
    await assertSucceeds(getDoc(doc(fs('viewer'), `orgs/${ORG}/templates/default`)));
    await assertSucceeds(getDoc(doc(fs('admin'), `orgs/${ORG}/templates/default`)));
    await assertFails(getDoc(doc(fs('suspended'), `orgs/${ORG}/templates/default`)));
    await assertFails(getDoc(doc(fs('stranger'), `orgs/${ORG}/templates/default`)));
    await assertFails(setDoc(doc(fs('admin'), `orgs/${ORG}/templates/default`), { template: { font: 'Arial' } }));
    await assertFails(setDoc(doc(fs('editor'), `orgs/${ORG}/templates/default`), { template: {} }));
    await assertFails(deleteDoc(doc(fs('admin'), `orgs/${ORG}/templates/default`)));
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}/templates/default`), { 'template.font': 'Arial' }));
    await assertFails(getDoc(doc(fs('viewer', noMfa('viewer@example.com')), `orgs/${ORG}/templates/default`)));
    await assertSucceeds(getDocs(collection(fs('viewer'), `orgs/${ORG}/templates`)));
    await assertFails(getDocs(collection(fs('stranger'), `orgs/${ORG}/templates`)));
  });
});

describe('תיקים: חומות סיניות', () => {
  it('רק מי ששותף עם התיק רואה אותו', async () => {
    for (const uid of ['partner', 'editor', 'viewer']) {
      await assertSucceeds(getDoc(doc(fs(uid), casePath)));
    }
  });

  it('מנהל ארגון בלי שיתוף לא רואה את התיק', async () => {
    await assertFails(getDoc(doc(fs('admin'), casePath)));
    await assertFails(getDoc(doc(fs('admin'), `${casePath}/documents/d1`)));
  });

  it('חבר ארגון בלי שיתוף לא רואה תיק ולא מסמכים', async () => {
    await assertFails(getDoc(doc(fs('outsider'), casePath)));
    await assertFails(getDocs(collection(fs('outsider'), `${casePath}/documents`)));
    await assertFails(getDocs(collection(fs('outsider'), `${casePath}/drafts`)));
  });

  it('משתמש מושעה מאבד גישה גם אם ההרשאה לתיק נשארה', async () => {
    await assertFails(getDoc(doc(fs('suspended'), casePath)));
  });

  it('הרשאה לתיק לא עוזרת למשתמש מארגון אחר', async () => {
    await assertFails(getDoc(doc(fs('stranger'), casePath)));
  });

  it('אי אפשר לפתוח או למחוק תיק מהלקוח', async () => {
    await assertFails(setDoc(doc(fs('partner'), `orgs/${ORG}/cases/new`), { title: 'x', createdBy: 'partner' }));
    await assertFails(deleteDoc(doc(fs('partner'), casePath)));
  });

  it('אי אפשר לתת לעצמך הרשאה לתיק', async () => {
    await assertFails(setDoc(doc(fs('outsider'), `${casePath}/access/outsider`), { role: 'owner' }));
    await assertFails(updateDoc(doc(fs('viewer'), `${casePath}/access/viewer`), { role: 'editor' }));
  });

  it('רשימת ההרשאות: האחראי רואה הכל, אחרים רק את עצמם', async () => {
    await assertSucceeds(getDocs(collection(fs('partner'), `${casePath}/access`)));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/access/viewer`)));
    await assertFails(getDocs(collection(fs('viewer'), `${casePath}/access`)));
  });

  it('שאילתת "התיקים שלי" מחזירה רק הרשאות של המשתמש עצמו', async () => {
    const db = fs('editor');
    await assertSucceeds(
      getDocs(query(collectionGroup(db, 'access'), where('uid', '==', 'editor'), where('orgId', '==', ORG))),
    );
    await assertFails(getDocs(query(collectionGroup(db, 'access'), where('uid', '==', 'partner'))));
    await assertFails(getDocs(collectionGroup(db, 'access')));
  });

  it('עורך מעדכן שדות מותרים; צופה לא', async () => {
    await assertSucceeds(updateDoc(doc(fs('editor'), casePath), { court: 'מחוזי מרכז' }));
    await assertFails(updateDoc(doc(fs('editor'), casePath), { createdBy: 'editor' }));
    await assertFails(updateDoc(doc(fs('viewer'), casePath), { court: 'x' }));
  });

  it('צופה בארגון לא עורך גם עם הרשאת עריכה בתיק', async () => {
    await assertSucceeds(getDoc(doc(fs('viewerEditor'), casePath)));
    await assertFails(updateDoc(doc(fs('viewerEditor'), casePath), { court: 'x' }));
  });
});

describe('מסמכים וטיוטות בתיק', () => {
  const newDoc = (uid: string, path = `${ORG}/cases/${CASE}`) => ({
    name: 'פרוטוקול.pdf',
    status: 'uploaded',
    uploadedBy: uid,
    storagePath: `orgs/${path}/documents/n1-p.pdf`,
  });

  it('עורך מעלה מסמך עם שדות תקינים', async () => {
    await assertSucceeds(setDoc(doc(collection(fs('editor'), `${casePath}/documents`), 'n1'), newDoc('editor')));
  });

  it('אי אפשר להתחזות למעלה אחר, לקבוע סטטוס עיבוד, או להפנות לתיק אחר', async () => {
    const col = collection(fs('editor'), `${casePath}/documents`);
    await assertFails(setDoc(doc(col, 'n1'), newDoc('partner')));
    await assertFails(setDoc(doc(col, 'n1'), { ...newDoc('editor'), status: 'processed' }));
    await assertFails(setDoc(doc(col, 'n1'), newDoc('editor', `${ORG}/cases/other`)));
    // שדות שרת אסורים ביצירה
    await assertFails(setDoc(doc(col, 'n1'), { ...newDoc('editor'), textPath: `${ORG}/cases/other/generated/text/x.txt` }));
    await assertFails(setDoc(doc(col, 'n1'), { ...newDoc('editor'), summary: 'מזויף' }));
    // גרסה חדשה עם סיווג בירושה מותרת
    await assertSucceeds(setDoc(doc(col, 'n1'), { ...newDoc('editor'), versionOf: 'd1', version: 2, docType: 'בקשה', topics: ['x'] }));
  });

  it('רשומת מסמך קשורה לקובץ שלה בלבד (אי אפשר להפנות כמה רשומות לאותו קובץ)', async () => {
    const col = collection(fs('editor'), `${casePath}/documents`);
    await assertFails(setDoc(doc(col, 'n2'), newDoc('editor')));
  });

  it('אחראי תיק שהורד בארגון לעורך מאבד את סמכות המחיקה', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), `orgs/${ORG}/members/partner`), { role: 'editor' });
    });
    await assertFails(deleteDoc(doc(fs('partner'), `${casePath}/documents/d1`)));
    await assertFails(getDoc(doc(fs('partner'), `${casePath}/access/editor`)));
    await assertSucceeds(getDoc(doc(fs('partner'), `${casePath}/documents/d1`)));
  });

  it('גודל קובץ ברשומת מסמך: מספר שלם חיובי עד 100MB', async () => {
    for (const size of [0, -5, 1.5, '10', 200 * 1024 * 1024]) {
      await assertFails(setDoc(doc(fs('editor'), `${casePath}/documents/sz1`), { ...newDoc('editor'), storagePath: `${casePath}/documents/sz1-a.pdf`, size }));
    }
    await assertSucceeds(setDoc(doc(fs('editor'), `${casePath}/documents/sz1`), { ...newDoc('editor'), storagePath: `${casePath}/documents/sz1-a.pdf`, size: 1234 }));
  });

  it('צופה לא מעלה מסמכים', async () => {
    await assertFails(setDoc(doc(collection(fs('viewer'), `${casePath}/documents`), 'n1'), newDoc('viewer')));
  });

  it('תיקון סיווג ידני מותר לעורך, שינוי נתיב הקובץ לא', async () => {
    const d = doc(fs('editor'), `${casePath}/documents/d1`);
    await assertSucceeds(updateDoc(d, { docType: 'בקשת מעצר', manualOverride: true }));
    await assertFails(updateDoc(d, { storagePath: 'orgs/org2/x' }));
    await assertFails(updateDoc(d, { status: 'processed' }));
  });

  it('רק אחראי התיק מוחק מסמך', async () => {
    await assertFails(deleteDoc(doc(fs('editor'), `${casePath}/documents/d1`)));
    await assertSucceeds(deleteDoc(doc(fs('partner'), `${casePath}/documents/d1`)));
  });

  it('טיוטות: נוצרות רק בשרת, חברי התיק קוראים', async () => {
    await assertFails(addDoc(collection(fs('editor'), `${casePath}/drafts`), { createdBy: 'editor' }));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/drafts/dr1`)));
    await assertFails(updateDoc(doc(fs('editor'), `${casePath}/drafts/dr1`), { status: 'ready' }));
    await assertFails(getDoc(doc(fs('outsider'), `${casePath}/drafts/dr1`)));
  });

  it('עריכות Word: השרת יוצר, חברי התיק קוראים, יוצר העריכה או אחראי התיק מוחקים', async () => {
    await assertFails(addDoc(collection(fs('editor'), `${casePath}/edits`), { createdBy: 'editor', status: 'queued' }));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/edits/ed1`)));
    await assertFails(getDoc(doc(fs('outsider'), `${casePath}/edits/ed1`)));
    await assertFails(updateDoc(doc(fs('editor'), `${casePath}/edits/ed1`), { outputPath: 'orgs/x/y.docx' }));
    await assertFails(deleteDoc(doc(fs('viewer'), `${casePath}/edits/ed1`)));
    await assertFails(deleteDoc(doc(fs('editor'), `${casePath}/edits/ed2`)));
    // תפקיד בארגון או השעיה: אין קריאה ואין מחיקה
    await assertFails(getDoc(doc(fs('admin'), `${casePath}/edits/ed1`)));
    await assertFails(deleteDoc(doc(fs('admin'), `${casePath}/edits/ed1`)));
    await assertFails(getDoc(doc(fs('suspended'), `${casePath}/edits/ed1`)));
    await assertSucceeds(deleteDoc(doc(fs('editor'), `${casePath}/edits/ed1`)));
    await assertSucceeds(deleteDoc(doc(fs('partner'), `${casePath}/edits/ed2`)));
  });

  it('חוברות נספחים: השרת יוצר, חברי התיק קוראים, היוצר או אחראי התיק מוחקים', async () => {
    await assertFails(addDoc(collection(fs('editor'), `${casePath}/booklets`), { createdBy: 'editor', storagePath: 'x.pdf' }));
    await assertFails(setDoc(doc(fs('partner'), `${casePath}/booklets/bk9`), { createdBy: 'partner' }));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/booklets/bk1`)));
    await assertSucceeds(getDocs(collection(fs('viewer'), `${casePath}/booklets`)));
    await assertFails(getDoc(doc(fs('outsider'), `${casePath}/booklets/bk1`)));
    await assertFails(getDoc(doc(fs('admin'), `${casePath}/booklets/bk1`)));
    await assertFails(getDoc(doc(fs('suspended'), `${casePath}/booklets/bk1`)));
    await assertFails(updateDoc(doc(fs('editor'), `${casePath}/booklets/bk1`), { storagePath: 'orgs/other/x.pdf' }));
    await assertFails(deleteDoc(doc(fs('viewer'), `${casePath}/booklets/bk1`)));
    await assertFails(deleteDoc(doc(fs('editor'), `${casePath}/booklets/bk2`)));
    await assertFails(deleteDoc(doc(fs('admin'), `${casePath}/booklets/bk1`)));
    await assertFails(getDocs(collection(fs('outsider'), `${casePath}/booklets`)));
    await assertFails(getDocs(collection(fs('admin'), `${casePath}/booklets`)));
    await assertFails(getDoc(doc(fs('viewer', noMfa('viewer@example.com')), `${casePath}/booklets/bk1`)));
    await assertSucceeds(deleteDoc(doc(fs('editor'), `${casePath}/booklets/bk1`)));
    await assertSucceeds(deleteDoc(doc(fs('partner'), `${casePath}/booklets/bk2`)));
  });

  it('קטעי חיפוש סמנטי: אין גישה מהלקוח, גם לאחראי התיק', async () => {
    await assertFails(getDoc(doc(fs('partner'), `${casePath}/chunks/d1_0`)));
    await assertFails(getDocs(collection(fs('viewer'), `${casePath}/chunks`)));
    await assertFails(setDoc(doc(fs('editor'), `${casePath}/chunks/d1_0`), { docId: 'd1', text: 'x' }));
  });

  it('הצד שמייצגים בתיק: עורך משנה, צופה לא, ורק טקסט קצר', async () => {
    await assertSucceeds(updateDoc(doc(fs('editor'), casePath), { represents: 'התובעת' }));
    await assertFails(updateDoc(doc(fs('viewer'), casePath), { represents: 'הנתבעת' }));
    await assertFails(updateDoc(doc(fs('outsider'), casePath), { represents: 'הנתבעת' }));
    await assertFails(updateDoc(doc(fs('editor'), casePath), { represents: 'א'.repeat(101) }));
    await assertFails(updateDoc(doc(fs('editor'), casePath), { represents: { a: 1 } }));
  });

  it('שאלות ותשובות מהבוט: שרת בלבד, גם לשותפים בתיק', async () => {
    const path = `${casePath}/channelChats/o1`;
    await env.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), path), { uid: 'editor', turns: [] });
      await assertSucceeds(getDoc(doc(c.firestore(), path)));
    });
    for (const who of ['partner', 'editor', 'viewer']) await assertFails(getDoc(doc(fs(who), path)));
    await assertFails(getDocs(collection(fs('editor'), `${casePath}/channelChats`)));
    await assertFails(setDoc(doc(fs('editor'), path), { uid: 'editor', turns: [] }));
  });

  it('פסיקה בתיק: עורך מוסיף ומאמת, צופה רק קורא', async () => {
    const col = collection(fs('editor'), `${casePath}/caselaw`);
    const manual = { citation: 'ע"פ 1234/20 פלוני נ\' מדינת ישראל', kind: 'case', source: 'manual', createdBy: 'editor' };
    await assertSucceeds(setDoc(doc(col, 'c1'), manual));
    await assertFails(addDoc(col, { ...manual, source: 'draft' }));
    await assertFails(addDoc(col, { ...manual, verified: true }));
    await assertFails(addDoc(collection(fs('viewer'), `${casePath}/caselaw`), { ...manual, createdBy: 'viewer' }));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/caselaw/c1`)));
    await assertSucceeds(
      updateDoc(doc(fs('editor'), `${casePath}/caselaw/c1`), { verified: true, verifiedBy: 'editor', verifiedAt: serverTimestamp(), docId: 'd1' }),
    );
    await assertFails(updateDoc(doc(fs('editor'), `${casePath}/caselaw/c1`), { docId: 'nope' }));
    await assertFails(updateDoc(doc(fs('partner'), `${casePath}/caselaw/c1`), { verifiedBy: 'someone' }));
    // ביטול אימות מוחק את המאמת; אי אפשר לסמן שוב בשם מישהו אחר
    await assertFails(updateDoc(doc(fs('partner'), `${casePath}/caselaw/c1`), { verified: false }));
    await assertSucceeds(
      updateDoc(doc(fs('partner'), `${casePath}/caselaw/c1`), { verified: false, verifiedBy: deleteField(), verifiedAt: deleteField() }),
    );
    await assertFails(updateDoc(doc(fs('partner'), `${casePath}/caselaw/c1`), { verified: true, verifiedBy: 'editor', verifiedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(doc(fs('editor'), `${casePath}/caselaw/c1`), { note: 'נבדק חלקית' }));
    // הוספה ידנית: המוסיף או אחראי התיק מוחקים, עורך אחר לא
    await assertFails(deleteDoc(doc(fs('viewer'), `${casePath}/caselaw/c1`)));
    await assertFails(updateDoc(doc(fs('editor'), `${casePath}/caselaw/c1`), { citation: 'אחר' }));
    await assertFails(updateDoc(doc(fs('viewer'), `${casePath}/caselaw/c1`), { verified: false }));
    await assertFails(getDoc(doc(fs('outsider'), `${casePath}/caselaw/c1`)));
  });

  it('ציר הזמן נכתב רק מהשרת', async () => {
    await assertFails(addDoc(collection(fs('partner'), `${casePath}/timeline`), { title: 'x' }));
  });
});

describe('ספריות', () => {
  const libDoc = (uid: string) => ({
    authorUid: uid,
    name: 'דוגמה.pdf',
    storagePath: `orgs/${ORG}/library/${uid}/x.pdf`,
    contentType: 'application/pdf',
    size: 4,
    track: 'private',
    status: 'uploaded',
  });

  it('ספריית הארגון: חברים קוראים, צופים לא כותבים, רק המחבר או מנהל משנים', async () => {
    await assertSucceeds(getDoc(doc(fs('viewer'), `orgs/${ORG}/library/l1`)));
    await assertFails(addDoc(collection(fs('viewer'), `orgs/${ORG}/library`), libDoc('viewer')));
    await assertSucceeds(addDoc(collection(fs('outsider'), `orgs/${ORG}/library`), libDoc('outsider')));
    // שדות שרת, נתיב קובץ לא בספרייה ונתיב לא חוקי נחסמים
    await assertFails(addDoc(collection(fs('outsider'), `orgs/${ORG}/library`), { ...libDoc('outsider'), summary: 'x' }));
    await assertFails(
      addDoc(collection(fs('outsider'), `orgs/${ORG}/library`), {
        ...libDoc('outsider'),
        storagePath: `orgs/${ORG}/cases/${CASE}/documents/p.pdf`,
      }),
    );
    // קובץ בתיקייה של משתמש אחר
    await assertFails(
      addDoc(collection(fs('outsider'), `orgs/${ORG}/library`), { ...libDoc('outsider'), storagePath: `orgs/${ORG}/library/editor/x.pdf` }),
    );
    await assertSucceeds(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { title: 'חדש', manualOverride: true }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { track: 'other' }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { status: 'ready' }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { textPath: 'orgs/x/generated/a.txt' }));
    await assertFails(updateDoc(doc(fs('outsider'), `orgs/${ORG}/library/l1`), { title: 'x' }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { authorUid: 'outsider' }));
    await assertSucceeds(deleteDoc(doc(fs('admin'), `orgs/${ORG}/library/l1`)));
    await assertFails(getDoc(doc(fs('stranger'), `orgs/${ORG}/library/l1`)));
  });

  it('ספרייה אישית: רק הבעלים', async () => {
    const mine = collection(fs('editor'), 'users/editor/examples');
    const ex = { name: 'a.pdf', storagePath: 'users/editor/examples/a.pdf', contentType: 'application/pdf', size: 4, track: 'private', status: 'uploaded' };
    await assertSucceeds(setDoc(doc(mine, 'e1'), ex));
    await assertFails(addDoc(mine, { ...ex, storagePath: 'users/partner/examples/a.pdf' }));
    await assertFails(addDoc(mine, { ...ex, textPath: 'x' }));
    await assertFails(addDoc(collection(fs('partner'), 'users/editor/examples'), ex));
    await assertFails(getDoc(doc(fs('partner'), 'users/editor/examples/e1')));
    await assertSucceeds(updateDoc(doc(fs('editor'), 'users/editor/examples/e1'), { docType: 'בקשה', manualOverride: true }));
    await assertFails(updateDoc(doc(fs('editor'), 'users/editor/examples/e1'), { status: 'ready' }));
    await assertFails(getDoc(doc(as(env, 'editor', noMfa('editor@example.com')).firestore(), 'users/editor/examples/e1')));
    await assertFails(deleteDoc(doc(fs('partner'), 'users/editor/examples/e1')));
    await assertSucceeds(deleteDoc(doc(fs('editor'), 'users/editor/examples/e1')));
  });

  it('הצעות לספרייה הכללית: המגיש ומנהל מערכת קוראים, אף אחד לא כותב', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'globalSubmissions/s1'), { submitterUid: 'editor', status: 'awaiting-user' });
      await setDoc(doc(ctx.firestore(), 'globalSubmissions/s3'), { submitterUid: 'editor', status: 'pending-review' });
    });
    const padmin = fs('partner', { ...verified('partner@example.com'), platformAdmin: true });
    await assertSucceeds(getDoc(doc(fs('editor'), 'globalSubmissions/s1')));
    await assertFails(getDoc(doc(fs('partner'), 'globalSubmissions/s1')));
    // מנהל מערכת לא רואה הצעה לפני שהמגיש אישר את ההשחרה
    await assertFails(getDoc(doc(padmin, 'globalSubmissions/s1')));
    await assertSucceeds(getDoc(doc(padmin, 'globalSubmissions/s3')));
    await assertFails(getDocs(collection(fs('editor'), 'globalSubmissions')));
    await assertFails(updateDoc(doc(fs('editor'), 'globalSubmissions/s1'), { status: 'pending-review' }));
    await assertFails(setDoc(doc(fs('editor'), 'globalSubmissions/s2'), { submitterUid: 'editor' }));
  });

  it('ספרייה כללית: קריאה בלבד', async () => {
    // מי שנרשם ועוד לא הצטרף לארגון לא קורא. חבר בארגון כלשהו ומנהל מערכת כן.
    await assertFails(getDoc(doc(fs('newbie'), 'globalLibrary/g1/content/text')));
    await assertFails(getDocs(collection(fs('newbie'), 'globalLibrary')));
    await assertSucceeds(getDocs(collection(fs('newbie', { ...verified('newbie@example.com'), platformAdmin: true }), 'globalLibrary')));
    await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), 'users/stranger'), { orgIds: ['org2'] }));
    await assertSucceeds(getDoc(doc(fs('stranger'), 'globalLibrary/g1/content/text')));
    await assertFails(setDoc(doc(fs('admin'), 'globalLibrary/g1/content/text'), { text: 'x' }));
    await assertSucceeds(getDocs(collection(fs('stranger'), 'globalLibrary')));
    // מי שנרשם דרך הבוט ועדיין בניסיון לא קורא את הספרייה; אחרי סיום הניסיון כן
    const stats = (trialOnly: boolean) => env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), 'userStats/stranger'), { trialOnly }));
    await stats(true);
    await assertFails(getDocs(collection(fs('stranger'), 'globalLibrary')));
    await assertFails(getDoc(doc(fs('stranger'), 'globalLibrary/g1/content/text')));
    await stats(false);
    await assertSucceeds(getDocs(collection(fs('stranger'), 'globalLibrary')));
    await assertFails(addDoc(collection(fs('admin'), 'globalLibrary'), { title: 'x' }));
  });
});

describe('לקוחות', () => {
  const client = (uid: string) => ({ name: 'לקוח', phone: '050', createdBy: uid });
  it('שותף יוצר ומעדכן רק שדות מותרים', async () => {
    const col = collection(fs('partner'), `orgs/${ORG}/clients`);
    await assertSucceeds(setDoc(doc(col, 'c1'), client('partner')));
    await assertFails(setDoc(doc(col, 'c2'), { ...client('partner'), isAdmin: true }));
    await assertFails(setDoc(doc(col, 'c3'), { ...client('partner'), notes: 5 }));
    await assertFails(setDoc(doc(col, 'c4'), client('editor')));
    await assertSucceeds(updateDoc(doc(col, 'c1'), { phone: '051' }));
    await assertFails(updateDoc(doc(col, 'c1'), { createdBy: 'x' }));
    await assertFails(updateDoc(doc(col, 'c1'), { extra: 1 }));
  });
  it('עורך לא רואה ולא יוצר לקוחות', async () => {
    await assertFails(setDoc(doc(collection(fs('editor'), `orgs/${ORG}/clients`), 'c5'), client('editor')));
  });
});

describe('מכסות ומרחבים אנונימיים', () => {
  it('מכסות ומונים סגורים ללקוח, גם למשתמש עצמו ולמנהל מערכת', async () => {
    const padmin = fs('padmin', { ...verified('padmin@example.com'), platformAdmin: true } as never);
    for (const [db, uid] of [[fs('editor'), 'editor'], [padmin, 'editor']] as const) {
      for (const path of [`userLimits/${uid}`, `userStats/${uid}`, `userGrants/${uid}`, 'payments/p1', 'checkouts/c1', 'subscriptions/s1', 'platformSettings/plans', 'platformSettings/trial', 'guestDeletions/x']) {
        await assertFails(getDoc(doc(db, path)));
        await assertFails(setDoc(doc(db, path), { drafts: 999 }));
      }
    }
  });

  it('מנהל ארגון בניסיון לא מסיר מעצמו את המגבלה, אבל כן משנה שם', async () => {
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { plan: 'full' }));
    await assertFails(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { plan: deleteField(), kind: 'x' }));
    await assertSucceeds(updateDoc(doc(fs('admin'), `orgs/${ORG}`), { name: 'שם חדש' }));
  });
});

describe('עבודה בטלגרם', () => {
  it('חיבורים, קישורים חד-פעמיים ותור ההודעות סגורים ללקוח, גם לבעל החיבור', async () => {
    for (const uid of ['editor', 'admin']) {
      const db = fs(uid);
      for (const path of ['channelLinks/telegram-1', 'channelTokens/h1', 'channelInbox/telegram-1', 'channelLocks/telegram-1']) {
        await assertFails(getDoc(doc(db, path)));
        await assertFails(updateDoc(doc(db, path), { uid }));
        await assertFails(deleteDoc(doc(db, path)));
      }
      // חיבור עצמי של חשבון הודעות היה עוקף אימות דו-שלבי
      await assertFails(setDoc(doc(db, 'channelLinks/telegram-2'), { uid, channel: 'telegram', chatId: '2' }));
      await assertFails(getDocs(query(collection(db, 'channelLinks'), where('uid', '==', uid))));
    }
  });

  it('אישור התיק לטלגרם נכתב רק מהשרת; שדות אחרים בתיק עדיין ניתנים לעדכון', async () => {
    await assertFails(updateDoc(doc(fs('partner'), casePath), { messaging: true }));
    await assertFails(updateDoc(doc(fs('editor'), casePath), { messaging: true }));
    await assertSucceeds(updateDoc(doc(fs('partner'), casePath), { title: 'שם חדש' }));
  });

  it('לקוח לא יכול לסמן מסמך כעותק מתיק אחר, כי עותק לא נספר במכסה', async () => {
    const data = {
      name: 'a.pdf',
      storagePath: `${casePath}/documents/cp1-a.pdf`,
      contentType: 'application/pdf',
      size: 10,
      uploadedBy: 'editor',
      uploadedAt: serverTimestamp(),
      status: 'uploaded',
    };
    const ref = doc(fs('editor'), `${casePath}/documents/cp1`);
    await assertFails(setDoc(ref, { ...data, copiedFrom: 'x' }));
    await assertSucceeds(setDoc(ref, data));
    await assertFails(updateDoc(ref, { copiedFrom: 'x' }));
  });

  it('לקוח לא יכול לשייך מסמך לערוץ הודעות', async () => {
    const data = {
      name: 'a.pdf',
      storagePath: `${casePath}/documents/ch1-a.pdf`,
      contentType: 'application/pdf',
      size: 10,
      uploadedBy: 'editor',
      uploadedAt: serverTimestamp(),
      status: 'uploaded',
    };
    await assertFails(setDoc(doc(fs('editor'), `${casePath}/documents/ch1`), { ...data, channel: { origin: 'x' } }));
    await assertSucceeds(setDoc(doc(fs('editor'), `${casePath}/documents/ch1`), data));
  });
});
