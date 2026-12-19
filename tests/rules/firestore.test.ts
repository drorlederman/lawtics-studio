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
} from 'firebase/firestore';
import { CASE, ORG, as, createEnv, noMfa, seed } from './setup';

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
    await assertSucceeds(setDoc(doc(fs('editor'), 'users/editor/styleProfile/current'), { tone: 'formal' }));
    await assertFails(getDoc(doc(fs('admin'), 'users/editor/styleProfile/current')));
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

  it('הזמנות ויומן פעולות: מנהל קורא, אף אחד לא כותב', async () => {
    await assertSucceeds(getDoc(doc(fs('admin'), `orgs/${ORG}/invites/i1`)));
    await assertFails(getDoc(doc(fs('partner'), `orgs/${ORG}/invites/i1`)));
    await assertSucceeds(getDoc(doc(fs('admin'), `orgs/${ORG}/audit/e1`)));
    await assertFails(getDoc(doc(fs('partner'), `orgs/${ORG}/audit/e1`)));
    await assertFails(addDoc(collection(fs('admin'), `orgs/${ORG}/audit`), { action: 'fake' }));
    await assertFails(deleteDoc(doc(fs('admin'), `orgs/${ORG}/audit/e1`)));
    await assertFails(addDoc(collection(fs('admin'), 'mail'), { to: 'a@b.c' }));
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
    storagePath: `orgs/${path}/documents/p.pdf`,
  });

  it('עורך מעלה מסמך עם שדות תקינים', async () => {
    await assertSucceeds(addDoc(collection(fs('editor'), `${casePath}/documents`), newDoc('editor')));
  });

  it('אי אפשר להתחזות למעלה אחר, לקבוע סטטוס עיבוד, או להפנות לתיק אחר', async () => {
    const col = collection(fs('editor'), `${casePath}/documents`);
    await assertFails(addDoc(col, newDoc('partner')));
    await assertFails(addDoc(col, { ...newDoc('editor'), status: 'processed' }));
    await assertFails(addDoc(col, newDoc('editor', `${ORG}/cases/other`)));
    // שדות שרת אסורים ביצירה
    await assertFails(addDoc(col, { ...newDoc('editor'), textPath: `${ORG}/cases/other/generated/text/x.txt` }));
    await assertFails(addDoc(col, { ...newDoc('editor'), summary: 'מזויף' }));
    // גרסה חדשה עם סיווג בירושה מותרת
    await assertSucceeds(addDoc(col, { ...newDoc('editor'), versionOf: 'd1', version: 2, docType: 'בקשה', topics: ['x'] }));
  });

  it('צופה לא מעלה מסמכים', async () => {
    await assertFails(addDoc(collection(fs('viewer'), `${casePath}/documents`), newDoc('viewer')));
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

  it('טיוטות: עורך יוצר בשמו, צופה רק קורא', async () => {
    await assertSucceeds(addDoc(collection(fs('editor'), `${casePath}/drafts`), { createdBy: 'editor' }));
    await assertFails(addDoc(collection(fs('editor'), `${casePath}/drafts`), { createdBy: 'partner' }));
    await assertSucceeds(getDoc(doc(fs('viewer'), `${casePath}/drafts/dr1`)));
    await assertFails(addDoc(collection(fs('viewer'), `${casePath}/drafts`), { createdBy: 'viewer' }));
  });

  it('ציר הזמן נכתב רק מהשרת', async () => {
    await assertFails(addDoc(collection(fs('partner'), `${casePath}/timeline`), { title: 'x' }));
  });
});

describe('ספריות', () => {
  it('ספריית הארגון: חברים קוראים, צופים לא כותבים, רק המחבר או מנהל משנים', async () => {
    await assertSucceeds(getDoc(doc(fs('viewer'), `orgs/${ORG}/library/l1`)));
    await assertFails(addDoc(collection(fs('viewer'), `orgs/${ORG}/library`), { authorUid: 'viewer' }));
    await assertSucceeds(addDoc(collection(fs('outsider'), `orgs/${ORG}/library`), { authorUid: 'outsider' }));
    await assertFails(updateDoc(doc(fs('outsider'), `orgs/${ORG}/library/l1`), { title: 'x' }));
    await assertFails(updateDoc(doc(fs('editor'), `orgs/${ORG}/library/l1`), { authorUid: 'outsider' }));
    await assertSucceeds(deleteDoc(doc(fs('admin'), `orgs/${ORG}/library/l1`)));
    await assertFails(getDoc(doc(fs('stranger'), `orgs/${ORG}/library/l1`)));
  });

  it('ספרייה כללית: קריאה בלבד', async () => {
    await assertSucceeds(getDocs(collection(fs('stranger'), 'globalLibrary')));
    await assertFails(addDoc(collection(fs('admin'), 'globalLibrary'), { title: 'x' }));
  });
});
