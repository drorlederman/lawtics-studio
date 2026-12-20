import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import { assertFails, assertSucceeds, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { deleteObject, getBytes, ref, uploadBytes } from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';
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
  await env.clearStorage();
  await seed(env);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await uploadBytes(ref(ctx.storage(), `${base}/existing.pdf`), pdf, { contentType: 'application/pdf' });
  });
});

const base = `orgs/${ORG}/cases/${CASE}/documents`;
const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const st = (uid: string, token?: Parameters<typeof as>[2]) => as(env, uid, token).storage();
const put = (uid: string, name: string, contentType = 'application/pdf', token?: Parameters<typeof as>[2]) =>
  uploadBytes(ref(st(uid, token), `${base}/${name}`), pdf, { contentType });

describe('Storage: קבצי תיק', () => {
  it('עורך מעלה PDF ו-Word', async () => {
    await assertSucceeds(put('editor', 'a.pdf'));
    await assertSucceeds(
      put('editor', 'b.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    );
  });

  it('סוג קובץ לא מורשה נחסם', async () => {
    await assertFails(put('editor', 'x.exe', 'application/x-msdownload'));
    await assertFails(put('editor', 'x.html', 'text/html'));
  });

  it('צופה, משתמש בלי גישה, ומי שלא עבר אימות דו-שלבי לא מעלים', async () => {
    await assertFails(put('viewer', 'v.pdf'));
    await assertFails(put('outsider', 'o.pdf'));
    await assertFails(put('admin', 'ad.pdf'));
    await assertFails(put('editor', 'n.pdf', 'application/pdf', noMfa('editor@example.com')));
  });

  it('קריאה רק עם גישה לתיק', async () => {
    await assertSucceeds(getBytes(ref(st('viewer'), `${base}/existing.pdf`)));
    await assertFails(getBytes(ref(st('outsider'), `${base}/existing.pdf`)));
    await assertFails(getBytes(ref(st('stranger'), `${base}/existing.pdf`)));
    await assertFails(getBytes(ref(st('suspended'), `${base}/existing.pdf`)));
  });

  it('אי אפשר לדרוס קובץ קיים; רק אחראי התיק מוחק', async () => {
    await assertFails(put('editor', 'existing.pdf'));
    await assertFails(deleteObject(ref(st('editor'), `${base}/existing.pdf`)));
    await assertSucceeds(deleteObject(ref(st('partner'), `${base}/existing.pdf`)));
  });

  it('קבצים שהשרת מייצר: קריאה בלבד', async () => {
    await assertFails(
      uploadBytes(ref(st('partner'), `orgs/${ORG}/cases/${CASE}/generated/draft.docx`), pdf, {
        contentType: 'application/pdf',
      }),
    );
  });

  it('קובץ עריכה: צופה בתיק קורא, מנהל בלי גישה לתיק לא, ואף אחד לא כותב', async () => {
    const path = `orgs/${ORG}/cases/${CASE}/generated/edits/e1.docx`;
    await env.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), path), pdf, { contentType: 'application/pdf' });
    });
    await assertSucceeds(getBytes(ref(st('viewer'), path)));
    await assertFails(getBytes(ref(st('admin'), path)));
    await assertFails(getBytes(ref(st('outsider'), path)));
    await assertFails(uploadBytes(ref(st('partner'), path), pdf, { contentType: 'application/pdf' }));
  });

  it('אחראי תיק שהורד בארגון לא מוחק קבצים', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), `orgs/${ORG}/members/partner`), { role: 'editor', status: 'active' }, { merge: true });
    });
    await assertFails(deleteObject(ref(st('partner'), `${base}/existing.pdf`)));
  });

  it('דוגמאות סגנון אישיות', async () => {
    await assertSucceeds(
      uploadBytes(ref(st('editor'), 'users/editor/styleSamples/s.pdf'), pdf, { contentType: 'application/pdf' }),
    );
    await assertFails(getBytes(ref(st('partner'), 'users/editor/styleSamples/s.pdf')));
  });

  it('ספרייה אישית וארגונית', async () => {
    await assertSucceeds(uploadBytes(ref(st('editor'), 'users/editor/examples/a.pdf'), pdf, { contentType: 'application/pdf' }));
    await assertFails(uploadBytes(ref(st('editor'), 'users/editor/examples/a.pdf'), pdf, { contentType: 'application/pdf' }));
    await assertFails(getBytes(ref(st('partner'), 'users/editor/examples/a.pdf')));
    await assertFails(deleteObject(ref(st('editor'), 'users/editor/examples/a.pdf')));
    await assertFails(uploadBytes(ref(st('editor'), 'users/editor/generated/examples/a.txt'), pdf, { contentType: 'text/plain' }));
    await assertSucceeds(uploadBytes(ref(st('editor'), `orgs/${ORG}/library/editor/b.pdf`), pdf, { contentType: 'application/pdf' }));
    await assertFails(uploadBytes(ref(st('editor'), `orgs/${ORG}/library/editor/b.pdf`), pdf, { contentType: 'application/pdf' }));
    await assertFails(uploadBytes(ref(st('editor'), `orgs/${ORG}/library/partner/b.pdf`), pdf, { contentType: 'application/pdf' }));
    await assertFails(uploadBytes(ref(st('editor'), `orgs/${ORG}/library/editor/x.exe`), pdf, { contentType: 'application/x-msdownload' }));
    await assertFails(uploadBytes(ref(st('viewer'), `orgs/${ORG}/library/viewer/c.pdf`), pdf, { contentType: 'application/pdf' }));
    await assertSucceeds(getBytes(ref(st('viewer'), `orgs/${ORG}/library/editor/b.pdf`)));
    await assertFails(getBytes(ref(st('stranger'), `orgs/${ORG}/library/editor/b.pdf`)));
    await assertFails(uploadBytes(ref(st('editor'), `orgs/${ORG}/generated/library/b.txt`), pdf, { contentType: 'text/plain' }));
  });
});
