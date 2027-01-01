import { logger } from 'firebase-functions/v2';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { z } from 'zod';
import { platformAudit, requirePlatformAdmin } from '../admin/platform';
import { ENFORCE_APP_CHECK, isEmulator, REGION } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { parse, requireUser } from '../lib/guard';
import { requireQuota } from '../lib/quota';
import { projectId, serviceAccountEmail } from '../lib/secrets';
import { BadTokenError, looksLikeToken, setupProblem } from './setup';
import { accountEmail, createToken, loadLink, telegramSettings, unlink } from './store';
import { api, botToken, webhookSecret } from './telegram';

const callOpts = () => ({ region: REGION, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() });

/** החיבור מחליף אימות דו-שלבי ל-30 יום, ולכן נוצר רק אחרי כניסה מלאה מהזמן האחרון */
const RECENT_LOGIN_MS = 60 * 60_000;

export const channelStatus = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const [settings, links] = await Promise.all([
    telegramSettings(),
    db.collection('channelLinks').where('uid', '==', user.uid).where('channel', '==', 'telegram').get(),
  ]);
  const l = links.empty ? null : await loadLink(links.docs[0].id);
  return {
    enabled: settings.enabled,
    botUsername: settings.enabled || user.platformAdmin ? settings.botUsername : '',
    link: l?.state === 'ok' ? { name: l.link.name, expiresAt: l.link.expiresAt.toMillis() } : null,
  };
});

/** קישור חד-פעמי לחיבור טלגרם, תקף 10 דקות */
export const createChannelLink = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  const authTime = Number(req.auth?.token.auth_time ?? 0) * 1000;
  // הטוקן תקף עד שעה גם אחרי החלפת סיסמה או איפוס, ולכן בודקים את החשבון עצמו
  if (Date.now() - authTime > RECENT_LOGIN_MS || !(await accountEmail(user.uid, authTime))) {
    throw new HttpsError('failed-precondition', 'מטעמי אבטחה, צאו מהמערכת, היכנסו מחדש ונסו שוב.');
  }
  const settings = await telegramSettings();
  if (!settings.enabled || !settings.botUsername) throw new HttpsError('failed-precondition', 'החיבור לטלגרם עדיין לא הופעל במערכת');
  await requireQuota(user.uid, 'channelLink');
  const token = await createToken(user.uid, 'telegram', authTime);
  return { url: `https://t.me/${settings.botUsername}?start=${token}` };
});

export const revokeChannelLink = onCall(callOpts(), async (req) => {
  const user = requireUser(req);
  await unlink(user.uid, 'telegram');
  return { ok: true };
});

/** הפעלה וכיבוי של הבוט לכל המערכת. כיבוי עוצר מיד קבלה ושליחה. */
export const adminSetTelegram = onCall(callOpts(), async (req) => {
  const user = await requirePlatformAdmin(req);
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.data);
  const ref = db.doc('platformSettings/telegram');
  let botUsername = (await telegramSettings()).botUsername;
  if (enabled) {
    try {
      const token = await botToken(true);
      if (!isEmulator() && !looksLikeToken(token)) throw new BadTokenError('secret value is not a bot token');
      botUsername = (await api<{ username: string }>('getMe', {}, token)).username;
      await api('setWebhook', {
        url: `https://${REGION}-${projectId()}.cloudfunctions.net/telegramWebhook`,
        secret_token: webhookSecret(token),
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: true,
        // הודעות מגיעות לפי הסדר: קובץ שנשלח אחרי החלפת תיק נשמר בתיק החדש
        max_connections: 1,
      }, token);
      await api('setMyCommands', {
        commands: [
          { command: 'new', description: 'מסמך חדש' },
          { command: 'fix', description: 'תיקון מסמך' },
          { command: 'docs', description: 'המסמכים שלי' },
          { command: 'copy', description: 'הוספת מסמכים מתיק אחר' },
          { command: 'cases', description: 'החלפת תיק' },
          { command: 'newcase', description: 'תיק חדש' },
          { command: 'status', description: 'מה המצב?' },
          { command: 'usage', description: 'שימוש ומכסה' },
          { command: 'help', description: 'איך זה עובד' },
          { command: 'human', description: 'נציג' },
          { command: 'privacy', description: 'פרטיות' },
          { command: 'delete', description: 'מחיקת מסמכים שנשמרו בלי חשבון' },
          { command: 'stop', description: 'ניתוק החיבור' },
        ],
      }, token);
    } catch (err) {
      logger.warn('telegram setup failed', { err: String(err).slice(0, 300) });
      throw new HttpsError('failed-precondition', setupProblem(err, await serviceAccountEmail().catch(() => 'חשבון השירות של הפונקציות')));
    }
  }
  await db.runTransaction(async (tx) => {
    tx.set(ref, { enabled, botUsername, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
    platformAudit({ action: 'telegram.updated', actorUid: user.uid, enabled }, tx);
  });
  return { ok: true, enabled, botUsername };
});
