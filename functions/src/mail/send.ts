import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions/v2';
import { defineString } from 'firebase-functions/params';
import nodemailer, { type Transporter } from 'nodemailer';
import { REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { readSecret, SecretMissingError } from '../lib/secrets';

/**
 * שליחת מיילים מהתור (אוסף mail), בלי תוסף: פונקציה באזור me-west1 ששולחת דרך SMTP.
 * פרטי השרת נשמרים בסוד SMTP_URL ב-Secret Manager, למשל smtps://user:pass@smtp-relay.brevo.com:465.
 * בלי הסוד המייל לא נשלח, ההזמנה מסומנת "לא נשלחה" והמנהל מעביר את הקישור בעצמו.
 * אחרי השליחה גוף המייל נמחק מהתור, כי הוא כולל קישור הזמנה עם טוקן.
 */

export const MAIL_FROM = defineString('MAIL_FROM', { default: 'Lawtics Studio <info@lawtics.co.il>' });

export type EmailStatus = 'queued' | 'sent' | 'failed' | 'not-configured';

let cached: { at: number; transport: Transporter | null } | null = null;

async function transport(): Promise<Transporter | null> {
  if (cached && Date.now() - cached.at < 10 * 60_000) return cached.transport;
  let t: Transporter | null = null;
  if (!isEmulator()) {
    try {
      t = nodemailer.createTransport(await readSecret('SMTP_URL'));
    } catch (err) {
      if (!(err instanceof SecretMissingError)) throw err;
    }
  }
  cached = { at: Date.now(), transport: t };
  return t;
}

export const mailReady = () => transport().then((t) => isEmulator() || !!t, () => false);

/** שליחה מיידית, למייל שהמשתמש מחכה לו. false אם השליחה לא מוגדרת או נכשלה. */
export async function sendMailNow(to: string, subject: string, text: string): Promise<boolean> {
  if (isEmulator()) {
    await db.doc('emulatorMail/last').set({ to, subject, text });
    return true;
  }
  try {
    const t = await transport();
    if (!t) return false;
    await t.sendMail({ from: MAIL_FROM.value(), to, subject, text });
    return true;
  } catch (err) {
    logger.error('mail send failed', { code: (err as { code?: string }).code ?? 'error' });
    return false;
  }
}

export const onMailQueued = onDocumentCreated({ region: REGION, document: 'mail/{mailId}', retry: false }, async (event) => {
  const snap = event.data;
  if (!snap) return;
  const data = snap.data() as { to?: string; message?: { subject?: string; html?: string; text?: string }; invitePath?: string };
  const setInvite = async (emailStatus: EmailStatus) => {
    // רק נתיב של הזמנה בארגון, שנכתב בשרת
    if (data.invitePath && /^orgs\/[^/]+\/invites\/[^/]+$/.test(data.invitePath)) {
      await db.doc(data.invitePath).update({ emailStatus, emailAt: FieldValue.serverTimestamp() }).catch(() => undefined);
    }
  };

  let state: EmailStatus;
  let error: string | undefined;
  try {
    const t = await transport();
    if (!t || !data.to || !data.message) {
      state = 'not-configured';
    } else {
      await t.sendMail({ from: MAIL_FROM.value(), to: data.to, subject: data.message.subject, html: data.message.html, text: data.message.text });
      state = 'sent';
    }
  } catch (err) {
    state = 'failed';
    // בלי כתובת או תוכן ביומן
    error = (err as { code?: string; responseCode?: number }).code ?? String((err as { responseCode?: number }).responseCode ?? 'error');
    logger.error('mail send failed', { mailId: snap.id, code: error });
  }
  await snap.ref.update({
    message: FieldValue.delete(),
    delivery: { state, ...(error ? { error } : {}), at: FieldValue.serverTimestamp() },
  });
  await setInvite(state);
});
