import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';

const root = resolve(import.meta.dirname, '../..');

export const ORG = 'org1';
export const OTHER_ORG = 'org2';
export const CASE = 'case1';

export async function createEnv(): Promise<RulesTestEnvironment> {
  return initializeTestEnvironment({
    projectId: 'demo-lawtics',
    firestore: {
      rules: readFileSync(resolve(root, 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
    storage: {
      rules: readFileSync(resolve(root, 'storage.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 9199,
    },
  });
}

/** טוקן של משתמש שעבר אימות מייל ואימות דו-שלבי */
export const verified = (email: string) => ({
  email,
  email_verified: true,
  firebase: { sign_in_provider: 'password', sign_in_second_factor: 'totp' },
});

/** משתמש מחובר בלי אימות דו-שלבי */
export const noMfa = (email: string) => ({
  email,
  email_verified: true,
  firebase: { sign_in_provider: 'password' },
});

export const as = (env: RulesTestEnvironment, uid: string, token = verified(`${uid}@example.com`)) =>
  env.authenticatedContext(uid, token);

/**
 * נתוני בסיס:
 * org1: admin (מנהל), partner (שותף, אחראי case1), editor (עורך עם גישת עריכה ל-case1),
 *       viewer (צופה עם גישת צפייה ל-case1), outsider (עורך בארגון בלי גישה לתיק),
 *       suspended (מושעה, עם הרשאת עריכה לתיק), viewerEditor (צופה בארגון שקיבל בטעות הרשאת עריכה)
 * org2: stranger (מנהל בארגון אחר)
 */
export async function seed(env: RulesTestEnvironment) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const m = (orgId: string, uid: string, role: string, status = 'active') =>
      setDoc(doc(db, `orgs/${orgId}/members/${uid}`), { role, status, email: `${uid}@example.com` });
    const a = (uid: string, role: string) =>
      setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/access/${uid}`), {
        uid,
        orgId: ORG,
        caseId: CASE,
        role,
        grantedBy: 'partner',
      });

    await setDoc(doc(db, `orgs/${ORG}`), { name: 'משרד א', tracks: ['private'] });
    await setDoc(doc(db, `orgs/${OTHER_ORG}`), { name: 'משרד ב', tracks: ['private'] });
    await m(ORG, 'admin', 'admin');
    await m(ORG, 'partner', 'partner');
    await m(ORG, 'editor', 'editor');
    await m(ORG, 'viewer', 'viewer');
    await m(ORG, 'outsider', 'editor');
    await m(ORG, 'suspended', 'editor', 'suspended');
    await m(ORG, 'viewerEditor', 'viewer');
    await m(OTHER_ORG, 'stranger', 'admin');

    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}`), {
      title: 'מדינת ישראל נ׳ פלוני',
      track: 'prosecution',
      caseType: 'legal',
      createdBy: 'partner',
      status: 'open',
    });
    await a('partner', 'owner');
    await a('editor', 'editor');
    await a('viewer', 'viewer');
    await a('suspended', 'editor');
    await a('viewerEditor', 'editor');
    await a('stranger', 'owner'); // גם אם נוצרה בטעות, משתמש מארגון אחר לא נכנס

    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/documents/d1`), {
      name: 'בקשת מעצר.pdf',
      status: 'uploaded',
      uploadedBy: 'editor',
      storagePath: `orgs/${ORG}/cases/${CASE}/documents/d1.pdf`,
    });
    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/drafts/dr1`), { createdBy: 'editor', title: 'ערר' });
    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/edits/ed1`), { createdBy: 'editor', status: 'ready' });
    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/edits/ed2`), { createdBy: 'partner', status: 'ready' });
    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/booklets/bk1`), { createdBy: 'editor', title: 'נספחים', pageCount: 3 });
    await setDoc(doc(db, `orgs/${ORG}/cases/${CASE}/booklets/bk2`), { createdBy: 'partner', title: 'נספחים', pageCount: 3 });
    await setDoc(doc(db, `orgs/${ORG}/audit/e1`), { action: 'case.created', actorUid: 'partner' });
    await setDoc(doc(db, `orgs/${ORG}/invites/i1`), { email: 'new@example.com', tokenHash: 'x', status: 'pending' });
    await setDoc(doc(db, `orgs/${ORG}/library/l1`), { authorUid: 'editor', title: 'דוגמה' });
    await setDoc(doc(db, 'channelLinks/telegram-1'), { uid: 'editor', channel: 'telegram', chatId: '1' });
    await setDoc(doc(db, 'channelTokens/h1'), { uid: 'editor', channel: 'telegram' });
    await setDoc(doc(db, 'channelLocks/telegram-1'), { owner: 'x' });
    await setDoc(doc(db, 'channelInbox/telegram-1'), { chatId: '1', text: 'שלום' });
    await setDoc(doc(db, `users/editor`), { email: 'editor@example.com', orgIds: [ORG] });
  });
}
