import { randomBytes, randomUUID } from 'node:crypto';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError, onRequest } from 'firebase-functions/v2/https';
import { REGION } from '../config';
import { copyDocuments, countNew } from '../documents/copy';
import { createEdit } from '../editing/edits';
import { readDocx } from '../editing/ooxml';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { deleteGuest, sweepGuests } from '../lib/guests';
import { consumeQuota } from '../lib/quota';
import { checkUnit, countMessage, getTrial, getUserLimits, QuotaError } from '../lib/quotas';
import { checkBudget, setUsageContext } from '../lib/usage';
import { sideAnswer } from '../drafting/side';
import { answer } from './ask';
import { deliverResult, usedNotes } from './deliver';
import { DOCX_MIME, fileType } from './files';
import { createGuest, MAX_GUEST_CASES, newGuestCase, offerGuest, redeemCode, sendCode, sendQuota } from './guest';
import { COMMANDS, copyRoute, intent, mentions, newCaseName, type Command } from './intents';
import { routeText } from './route';
import {
  acceptTerms,
  accountEmail,
  CASE_IDLE_MS,
  caseFor,
  linkId,
  linkRef,
  listCases,
  loadLink,
  patchLink,
  redeemToken,
  siteUrl,
  telegramSettings,
  unlinkChat,
  type CaseKey,
  type CaseRef,
  type Held,
  type HeldFile,
  type Link,
} from './store';
import {
  api,
  botToken,
  download,
  MAX_DOWNLOAD,
  parseUpdate,
  secretMatches,
  sendMenu,
  splitText,
  sendText,
  webhookSecret,
  type Button,
  type Incoming,
  type IncomingFile,
  type TgUpdate,
} from './telegram';
import { caseDocs, describeDocs, listDocs, startDraft } from './waiting';

const SUPPORT_EMAIL = 'info@lawtics.co.il';
const MENU = {
  draft: 'מסמך חדש',
  fix: 'תיקון מסמך',
  docs: 'המסמכים שלי',
  copy: 'הוספה מתיק אחר',
  cases: 'החלפת תיק',
  newCase: 'תיק חדש',
  status: 'מה המצב?',
  more: 'עוד אפשרויות',
  // הכפתורים האלה עברו ל"עוד אפשרויות", ועדיין מופיעים בשיחות ישנות
  human: 'נציג',
  join: 'פתיחת חשבון',
  wipe: 'מחיקת הכול',
} as const;
const KEYBOARD = [
  [MENU.draft, MENU.fix],
  [MENU.docs, MENU.copy],
  [MENU.cases, MENU.newCase],
  [MENU.status, MENU.more],
];
/** מקדמים כשהכפתורים משתנים. טלגרם מחליפה אותם רק כשנשלחת הודעה עם התפריט החדש. */
const MENU_VERSION = 2;
const SLASH: Record<string, Command> = { '/new': 'draft', '/fix': 'fix', '/docs': 'docs', '/copy': 'copy', '/cases': 'cases', '/newcase': 'newCase', '/status': 'status', '/more': 'more', '/start': 'help', '/help': 'help', '/human': 'human', '/join': 'join' };
const pressed = (text: string): Command | undefined => SLASH[text] ?? COMMANDS.find((c) => (MENU as Record<string, string>)[c] === text);

/** כפתור בתוך הודעה שמפעיל פקודה, כדי שאף אחד לא יצטרך להקליד אותה */
const BUTTON_COMMANDS = ['help', 'human', 'join', 'copy', 'privacy', 'stop', 'delete'];
const button = (text: string, command: string): Button => ({ text, data: `m:${command}` });

const TERMS = [
  'לפני שמתחילים, חשוב לדעת:',
  '',
  '1. המסמכים נכתבים בבינה מלאכותית ויכולות להיות בהם טעויות. זה לא ייעוץ משפטי.',
  '2. האחריות לבדוק כל מסמך עם עורך דין לפני שמשתמשים בו היא שלך.',
  '3. ההודעות והקבצים עוברים דרך טלגרם ונשמרים גם אצלה. מסמך רגיש במיוחד עדיף להעלות באתר.',
  '',
  'מנהל המערכת רואה נתוני שימוש (כמויות, תאריכים ועלות), אבל לא תוכן ולא שמות קבצים.',
].join('\n');

/** האישור קשור לחיבור מסוים: כפתור מחיבור קודם לא מאשר חשבון אחר */
const termsData = (origin: string) => `terms:${origin.slice(0, 16)}`;

/** מי שקיבל קישור של מישהו אחר צריך לראות לאיזה חשבון המסמכים שלו יגיעו */
async function askTerms(chatId: string, email: string, origin: string, hello = ''): Promise<void> {
  await sendText(
    chatId,
    `${hello}הטלגרם הזה מחובר לחשבון:\n${email}\n\nאם זה לא החשבון שלך, לוחצים על ניתוק.\n\n${TERMS}`,
    [[{ text: 'זה החשבון שלי, ואני מסכים/ה', data: termsData(origin) }], [button('זה לא החשבון שלי, לנתק', 'stop')]],
  );
}

const HOW = [
  'איך זה עובד:',
  '1. שולחים לכאן מסמכים או צילומים, והם נשמרים בתיק.',
  '2. כותבים איזה מסמך צריך, למשל: "צריך תשובה לתביעה".',
  '3. מקבלים קובץ Word. רוצים לשנות? כותבים מה, והתיקונים יסומנו בקובץ.',
  '4. יש שאלה על הקובץ או על המסמכים? פשוט שואלים, למשל: "מטעם מי נכתבה התגובה?"',
  '',
  'לכל תיק יש מסמכים משלו, ורק הם משמשים לכתיבה בו.',
  'כל הפעולות נמצאות בכפתורים שלמטה, ואפשר גם לבקש במילים. למשל: "תעביר את כל המסמכים לתיק של דנה".',
].join('\n');

// ---------- קבלה ----------

/**
 * כתובת ה-webhook. מאמת את הסוד של טלגרם, שומר את ההודעה בתור ועונה מיד; הטיפול רץ בטריגר.
 * מזהה העדכון הוא שם הרשומה, ולכן שליחה חוזרת של טלגרם לא מטופלת פעמיים.
 */
export const telegramWebhook = onRequest({ region: REGION, invoker: 'public', maxInstances: 10 }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }
  const expected = await botToken().then(webhookSecret, () => null);
  if (!expected || !secretMatches(req.get('x-telegram-bot-api-secret-token'), expected)) {
    res.status(403).end();
    return;
  }
  const update = (req.body ?? {}) as TgUpdate;
  const msg = parseUpdate(update);
  if (msg && Number.isSafeInteger(update.update_id) && (await telegramSettings()).enabled) {
    try {
      await db.doc(`channelInbox/telegram-${update.update_id}`).create({
        ...msg,
        seq: update.update_id,
        // גם אם הטיפול נכשל, תוכן ההודעה לא נשאר בתור
        expireAt: Timestamp.fromMillis(Date.now() + 86_400_000),
      });
    } catch (err) {
      // 6 = ALREADY_EXISTS: טלגרם שלחה שוב
      if ((err as { code?: number }).code !== 6) throw err;
    }
  }
  res.status(200).end();
});

/** נעילה של שיחה אחת. מתחדשת כל דקה בזמן העבודה, ומשתחררת לבד אם הפונקציה נפלה. */
const LOCK_MS = 4 * 60_000;
/** אחרי הזמן הזה לא לוקחים הודעה נוספת, ומעבירים את השאר לריצה חדשה */
const DRAIN_MS = 5 * 60_000;

type Queued = Incoming & { seq: number };
interface Run {
  owner: string;
  eventId: string;
}

const queuedFor = (chatId: string) => db.collection('channelInbox').where('chatId', '==', chatId).get();
const lockRef = (chatId: string) => db.doc(`channelLocks/telegram-${chatId}`);

/** busy: ריצה אחרת מטפלת. redelivered: זו מסירה חוזרת של האירוע שמחזיק בנעילה. crashed: הריצה הקודמת נפלה באמצע. */
async function lock(chatId: string, run: Run): Promise<'ok' | 'crashed' | 'busy' | 'redelivered'> {
  return db.runTransaction(async (tx) => {
    const l = await tx.get(lockRef(chatId));
    const mine = l.get('owner') === run.owner;
    if (l.exists && !mine && l.get('until').toMillis() > Date.now()) return l.get('eventId') === run.eventId ? 'redelivered' : 'busy';
    const until = Timestamp.fromMillis(Date.now() + LOCK_MS);
    tx.set(lockRef(chatId), { ...run, until, expireAt: until });
    // ריצה שהסתיימה כרגיל מוחקת את הנעילה, ולכן נעילה ישנה של ריצה אחרת אומרת שהיא נקטעה
    return l.exists && !mine ? 'crashed' : 'ok';
  });
}

async function unlock(chatId: string, run: Run): Promise<void> {
  await db.runTransaction(async (tx) => {
    if ((await tx.get(lockRef(chatId))).get('owner') === run.owner) tx.delete(lockRef(chatId));
  });
}

/** ההודעה הבאה בשיחה. תוכנה נמחק מהתור באותה טרנזקציה: פעם אחת בלבד, ובלי עותק שנשאר. */
async function next(chatId: string): Promise<Queued | null> {
  const s = await queuedFor(chatId);
  if (s.empty) return null;
  const ref = [...s.docs].sort((a, b) => a.get('seq') - b.get('seq'))[0].ref;
  return db.runTransaction(async (tx) => {
    const cur = await tx.get(ref);
    if (cur.get('chatId') !== chatId) return null;
    tx.set(ref, { status: 'taken', expireAt: cur.get('expireAt') });
    return cur.data() as Queued;
  });
}

async function handleSafely(msg: Queued, run: Run): Promise<void> {
  const renew = setInterval(() => void lock(msg.chatId, run).catch(() => undefined), 60_000);
  try {
    await handle(msg);
  } catch (err) {
    if (err instanceof QuotaError) return void (await sendQuota(msg.chatId, err).catch(() => undefined));
    logger.error('channel message failed', { seq: msg.seq, err: String(err).slice(0, 300) });
    const text = err instanceof HttpsError ? err.message : 'משהו השתבש אצלי. אפשר לנסות שוב בעוד רגע.';
    await sendText(msg.chatId, text).catch(() => undefined);
  } finally {
    clearInterval(renew);
  }
}

/**
 * הודעות של שיחה אחת מטופלות אחת אחרי השנייה, לפי הסדר שנשלחו. בלי זה, קובץ שנשלח מיד אחרי
 * החלפת תיק היה יכול להישמר בתיק הקודם. ריצה שלא קיבלה את הנעילה יוצאת, והריצה הנועלת מטפלת גם בהודעה שלה.
 * retry: אם הריצה הנועלת נופלת, האירוע שלה נמסר שוב וממשיך את התור מהמקום שבו נעצר.
 */
export const onChannelMessage = onDocumentCreated(
  { region: REGION, document: 'channelInbox/{messageId}', memory: '1GiB', timeoutSeconds: 540, retry: true },
  async (event) => {
    const chatId = (event.data?.get('chatId') ?? event.data?.get('wakeFor')) as string | undefined;
    if (!chatId) return;
    const run: Run = { owner: randomUUID(), eventId: event.id };
    const started = Date.now();
    const inTime = () => Date.now() - started < DRAIN_MS;
    // אחרי השחרור בודקים שוב: הודעה שהגיעה רגע לפניו כבר ויתרה על הנעילה
    while (!(await queuedFor(chatId)).empty) {
      if (!inTime()) {
        await db.doc(`channelInbox/wake-${run.owner}`).set({ wakeFor: chatId, expireAt: Timestamp.fromMillis(Date.now() + 86_400_000) });
        return;
      }
      const got = await lock(chatId, run);
      if (got === 'busy') return;
      if (got === 'redelivered') throw new Error('previous run still holds the lock; retry later');
      try {
        if (got === 'crashed') await sendText(chatId, 'הייתה לי תקלה באמצע הטיפול בהודעה שלך. אם משהו ששלחת לא קיבל תשובה, צריך לשלוח אותו שוב.').catch(() => undefined);
        for (let msg = await next(chatId); msg; msg = inTime() ? await next(chatId) : null) await handleSafely(msg, run);
      } finally {
        await unlock(chatId, run);
      }
    }
    await sweepGuests().catch((err) => logger.error('guest sweep failed', { err: String(err).slice(0, 300) }));
  },
);

// ---------- שיחה ----------

export async function handle(incoming: Incoming): Promise<void> {
  let msg = incoming;
  // כיבוי הבוט חל גם על הודעות שכבר בתור
  if (!(await telegramSettings()).enabled) return;
  const id = linkId('telegram', msg.chatId);
  const asked = msg.button?.data.startsWith('m:') ? msg.button.data.slice(2) : '';
  if (msg.button && BUTTON_COMMANDS.includes(asked)) {
    await api('answerCallbackQuery', { callback_query_id: msg.button.callbackId }).catch(() => undefined);
    msg = { ...msg, button: null, text: `/${asked}` };
  }
  // גם חשבונות לא מחוברים מוגבלים, כי כל אחד יכול לכתוב לבוט
  if (msg.text === '/stop' || msg.text === '/delete' || msg.text === MENU.wipe) {
    const s = await loadLink(id);
    if (s.state === 'ok' && s.link.guestOrg) {
      await sendText(msg.chatId, 'למחוק את כל התיקים, המסמכים והטיוטות שלך? אי אפשר לשחזר אותם אחר כך.', [
        [{ text: 'כן, למחוק הכול', data: `del:${s.link.guestOrg}` }, { text: 'לא', data: 'keep' }],
      ]);
      return;
    }
    if (msg.text !== '/stop') {
      await sendText(msg.chatId, s.state === 'ok' ? `מסמכים של חשבון מוחקים באתר: ${siteUrl('/cases')}` : 'אין כאן מסמכים למחיקה.');
      return;
    }
    await unlinkChat(id);
    await sendText(msg.chatId, 'ניתקתי את החיבור. התיקים והמסמכים נשארים באתר. ההודעות שכבר נשלחו נשארות בטלגרם, ואפשר למחוק אותן כאן.');
    return;
  }
  if (!(await consumeQuota(id, 'channelMessage'))) {
    if (await consumeQuota(id, 'channelNotice')) await sendText(msg.chatId, 'הגיעו יותר מדי הודעות בשעה האחרונה, ולכן אני לא מטפל בחדשות. אפשר להמשיך בעוד שעה, ולשלוח שוב את מה שלא קיבל תשובה.');
    return;
  }
  if (msg.button) await api('answerCallbackQuery', { callback_query_id: msg.button.callbackId }).catch(() => undefined);

  if (msg.text === '/privacy') {
    await sendText(msg.chatId, `מדיניות הפרטיות: ${siteUrl('/privacy')}`);
    return;
  }

  const start = /^\/start(?:\s+(\S+))?$/.exec(msg.text);
  if (start?.[1]) {
    const done = await redeemToken(start[1], 'telegram', msg.chatId, msg.name);
    if (done.state === 'ok') {
      await askTerms(msg.chatId, done.email, done.origin, `שלום${msg.name ? ` ${msg.name}` : ''}! `);
      return;
    }
    if (done.state === 'guest') {
      await sendText(msg.chatId, 'יש כאן מסמכים ששמרת בלי חשבון, ולכן עוד לא חיברתי. כדי להעביר אותם לחשבון שלך לוחצים "פתיחת חשבון" וכותבים את המייל של החשבון. אם אין בהם צורך, מוחקים אותם ואז פותחים שוב את הקישור.', [[{ text: 'פתיחת חשבון', data: 'join' }], [button(MENU.wipe, 'delete')]]);
      return;
    }
    if (done.state === 'other-account') {
      await sendText(msg.chatId, 'הטלגרם הזה כבר מחובר לחשבון אחר, ולכן לא שיניתי כלום. אם רוצים להחליף חשבון, מנתקים אותו ואז פותחים שוב את הקישור.', [[button('ניתוק החשבון המחובר', 'stop')]]);
      return;
    }
    await sendText(msg.chatId, `הקישור כבר לא בתוקף. אפשר ליצור קישור חדש באתר: ${siteUrl('/messaging')}`);
    return;
  }

  let l = await loadLink(id);
  if (l.state === 'none' && (await getTrial()).enabled) {
    if (msg.button?.data !== 'guestok') return offerGuest('telegram', msg.chatId);
    if (!(await createGuest(id, 'telegram', msg.chatId))) return offerGuest('telegram', msg.chatId);
    l = await loadLink(id);
    if (l.state === 'ok') {
      await showMenu(id, l.link, HOW);
      await sendText(msg.chatId, 'פתחתי לך תיק. אפשר לשלוח מסמך, או לכתוב מה צריך.');
    }
    return;
  }
  if (l.state !== 'ok') {
    await sendText(
      msg.chatId,
      l.state === 'expired'
        ? `מטעמי אבטחה צריך לחבר מחדש את הטלגרם מדי פעם. מחדשים כאן: ${siteUrl('/messaging')}`
        : `שלום! כדי להתחיל צריך לחבר את הטלגרם לחשבון שלך. נכנסים לכאן ולוחצים "חיבור": ${siteUrl('/messaging')}`,
    );
    return;
  }
  const link = l.link;
  if (link.guestOrg) {
    await patchLink(id, link.uid, { guestActiveAt: Timestamp.now() });
    const leaving = msg.button && /^(del:|keep|join)/.test(msg.button.data);
    if (!leaving && msg.text !== '/join' && msg.text !== MENU.join && !link.awaitingEmail && !link.emailCode && !(await getTrial()).enabled) {
      await sendText(msg.chatId, 'השימוש בלי חשבון מושהה כרגע. אפשר לפתוח חשבון ולהעביר אליו את המסמכים, או למחוק אותם.', [[{ text: 'פתיחת חשבון', data: 'join' }], [button(MENU.wipe, 'delete')]]);
      return;
    }
  }
  await countMessage(link.uid);
  if (!link.termsAt) {
    if (msg.button?.data === termsData(link.origin)) {
      await acceptTerms(id, link.uid);
      await showMenu(id, link, HOW);
      await showCases(id, link, 'באיזה תיק עובדים?');
      return;
    }
    const email = await accountEmail(link.uid, link.authTime);
    if (email) await askTerms(msg.chatId, email, link.origin);
    return;
  }

  if (link.menu !== MENU_VERSION) await showMenu(id, link, 'עדכנתי את התפריט. כל הפעולות מופיעות עכשיו בכפתורים שלמטה, ואפשר גם לבקש במילים.');

  // טיוטה שאושרה ומחכה למסמך שנתקע בקריאה: כל הודעה היא הזדמנות להתחיל אותה
  if (link.pending?.waiting) await startDraft(id, link.pending.id, false);

  if (msg.button) return onButton(id, link, msg.button.data);
  if (msg.file) return onFile(id, link, msg.file, msg.text);
  if (msg.unsupported) {
    await sendText(msg.chatId, 'אני יודע לקרוא טקסט, מסמכים וצילומים. הודעות קוליות וסרטונים עדיין לא.');
    return;
  }
  return onText(id, link, msg.text);
}

async function showMenu(id: string, link: Link, text: string): Promise<void> {
  await sendMenu(link.chatId, text, KEYBOARD);
  if (link.menu !== MENU_VERSION) await patchLink(id, link.uid, { menu: MENU_VERSION });
}

/** רשימת התיקים לבחירה. תיק יחיד נבחר לבד. */
async function showCases(id: string, link: Link, title: string, heldId?: string): Promise<CaseRef | null> {
  const { cases, more } = await listCases(link.uid);
  if (!cases.length) {
    await sendText(
      link.chatId,
      `אין עדיין תיק שפתוח לעבודה מכאן. באתר נכנסים לתיק, בוחרים "שיתוף" ומסמנים "עבודה על התיק דרך טלגרם": ${siteUrl('/cases')}`,
    );
    return null;
  }
  if (cases.length === 1) {
    await choose(id, link, cases[0]);
    await sendText(link.chatId, `עובדים על התיק: ${cases[0].title}`);
    return cases[0];
  }
  await sendText(
    link.chatId,
    more ? `${title}\n(מוצגים התיקים שעודכנו לאחרונה)` : title,
    cases.map((c) => [{ text: c.title, data: `c:${c.orgId}:${c.caseId}${heldId ? `:${heldId}` : ''}` }]),
  );
  return null;
}

const sameCase = (a: CaseKey, b: CaseKey) => a.orgId === b.orgId && a.caseId === b.caseId;

const choose = (id: string, link: Link, c: CaseRef) =>
  patchLink(id, link.uid, {
    current: { orgId: c.orgId, caseId: c.caseId },
    currentAt: FieldValue.serverTimestamp(),
    // קובץ ובקשה של תיק אחר לא עוברים לתיק החדש
    ...(link.last && !sameCase(link.last, c) ? { last: FieldValue.delete() } : {}),
    ...(link.pending && !sameCase(link.pending, c) ? { pending: FieldValue.delete() } : {}),
  });

/** התיק הנוכחי, אם עדיין מותר ואם לא עבר זמן רב. אחרת null. */
async function currentCase(id: string, link: Link): Promise<CaseRef | null> {
  if (link.current) {
    const c = await caseFor(link.uid, link.current);
    const recent = Date.now() - (link.currentAt?.toMillis() ?? 0) < CASE_IDLE_MS;
    if (c && (recent || (await listCases(link.uid)).cases.length === 1)) {
      await patchLink(id, link.uid, { currentAt: FieldValue.serverTimestamp() });
      return c;
    }
  }
  return null;
}

/** מה שחיכה לתשובה יותר מזה לא נשמר, כדי שלא יצוץ בתיק אחר כעבור שעות */
const HELD_MS = 15 * 60_000;

const MAX_HELD = 20;

/** אין תיק נוכחי: שומרים את מה שנשלח ושואלים. כמה קבצים שנשלחו יחד מקבלים שאלה אחת. */
async function holdAndAsk(id: string, link: Link, add: { file?: HeldFile; text?: string }): Promise<void> {
  const r = await db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    if (!l.exists || l.get('uid') !== link.uid) return null;
    const prev = l.get('held') as Held | undefined;
    const live = prev && Date.now() - prev.at.toMillis() < HELD_MS ? prev : null;
    if (add.file && (live?.files.length ?? 0) >= MAX_HELD) return { full: true as const };
    const ask = !live || Date.now() - live.at.toMillis() > 15_000 || !!add.text;
    const held: Held = {
      // שאלה חדשה מקבלת מזהה חדש, כך שהכפתורים של השאלה הקודמת כבר לא קובעים לאן הקבצים נשמרים
      id: ask || !live ? randomBytes(4).toString('hex') : live.id,
      at: Timestamp.now(),
      files: [...(live?.files ?? []), ...(add.file ? [add.file] : [])],
      text: add.text ?? live?.text ?? '',
    };
    tx.update(l.ref, { held });
    return { full: false as const, held, ask };
  });
  if (!r) return;
  if (r.full) {
    await sendText(link.chatId, `את "${add.file?.name}" לא שמרתי, כי כבר מחכים ${MAX_HELD} קבצים. קודם בוחרים תיק, ואז שולחים אותו שוב.`);
    return;
  }
  if (!r.ask) return;
  const only = await showCases(id, link, heldQuestion(r.held), r.held.id);
  if (only) await releaseHeld(id, link, only, r.held.id);
}

function heldQuestion(h: Held): string {
  if (!h.files.length) return 'באיזה תיק מדובר?';
  if (h.files.length === 1) return `קיבלתי את "${h.files[0].name}". לאיזה תיק לשמור?`;
  return `מחכים לשמירה ${h.files.length} קבצים:\n${h.files.map((f) => `• ${f.name.slice(0, 100)}`).join('\n')}\n\nלאיזה תיק לשמור את כולם?`;
}

/** ממשיך עם מה שחיכה, רק אם התיק נבחר בתשובה לשאלה עליו */
async function releaseHeld(id: string, link: Link, c: CaseRef, heldId: string | undefined): Promise<void> {
  const held = await db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    const h = l.get('held') as Held | undefined;
    if (!l.exists || l.get('uid') !== link.uid || !h) return null;
    tx.update(l.ref, { held: FieldValue.delete() });
    return h;
  });
  if (!held) return;
  if (held.id !== heldId || Date.now() - held.at.toMillis() > HELD_MS) {
    await sendText(link.chatId, 'מה ששלחת קודם לא נשמר, כי עבר זמן או שלא נבחר לו תיק. אפשר לשלוח שוב.');
    return;
  }
  const lost: string[] = [];
  for (const f of held.files) {
    try {
      await saveFile(id, link, c, f);
    } catch (err) {
      if (err instanceof QuotaError) throw err;
      logger.error('held file not saved', { err: String(err).slice(0, 300) });
      lost.push(f.name);
    }
  }
  if (lost.length) await sendText(link.chatId, `לא הצלחתי לשמור, וצריך לשלוח שוב:\n${lost.map((n) => `• ${n.slice(0, 100)}`).join('\n')}`);
  if (held.text) {
    const fresh = await loadLink(id);
    if (fresh.state === 'ok') await request(id, fresh.link, c, held.text);
  }
}

async function askEmail(id: string, link: Link): Promise<void> {
  if (!link.guestOrg) return;
  await patchLink(id, link.uid, { awaitingEmail: true, emailCode: FieldValue.delete(), awaitingRequest: FieldValue.delete(), awaitingCase: FieldValue.delete() });
  await sendText(link.chatId, 'מה כתובת המייל שלך? אם כבר יש לך חשבון באתר, כותבים את המייל של החשבון. אשלח לשם קוד, כדי לוודא שהיא שלך.');
}

/** תשובה לשאלה שהבוט שאל שיחה אנונימית. true אם ההודעה טופלה. */
async function onAnswer(id: string, link: Link, text: string): Promise<boolean> {
  if (!link.guestOrg || (!link.awaitingEmail && !link.awaitingCase && !link.emailCode)) return false;
  // כפתור או פקודה במקום תשובה: יוצאים מהשאלה
  const command = text.startsWith('/') || !!pressed(text);
  const clear = { awaitingEmail: FieldValue.delete(), emailCode: FieldValue.delete(), awaitingCase: FieldValue.delete() };
  if (command) {
    await patchLink(id, link.uid, clear);
    return false;
  }
  if (link.awaitingEmail) {
    // בקשה רגילה, ולא מייל: חוזרים לשיחה הרגילה
    if (!text.includes('@')) {
      await patchLink(id, link.uid, clear);
      return false;
    }
    const { sent, reply } = await sendCode(id, link, text);
    if (sent) await patchLink(id, link.uid, { awaitingEmail: FieldValue.delete() });
    await sendText(link.chatId, reply);
    return true;
  }
  if (link.emailCode) {
    if (!/^[\d\s-]{4,12}$/.test(text)) {
      await patchLink(id, link.uid, clear);
      return false;
    }
    const { done, reply } = await redeemCode(id, link, text);
    if (done) await patchLink(id, link.uid, clear);
    await sendText(link.chatId, reply);
    return true;
  }
  await patchLink(id, link.uid, clear);
  await createCase(id, link, text);
  return true;
}

async function openCase(id: string, link: Link, key: CaseKey, heldId?: string): Promise<void> {
  // אם הבחירה תיכשל באמצע, הקובץ הבא לא יישמר בתיק הקודם
  await patchLink(id, link.uid, { current: FieldValue.delete() });
  const c = await caseFor(link.uid, key);
  if (!c) {
    await sendText(link.chatId, 'אין לך גישה לתיק הזה מכאן.');
    return;
  }
  await choose(id, link, c);
  await sendText(link.chatId, `עובדים על התיק: ${c.title}`);
  return releaseHeld(id, link, c, heldId);
}

async function onButton(id: string, link: Link, data: string): Promise<void> {
  const [kind, a, b, heldId] = data.split(':');
  const valid = (x: string | undefined): x is string => !!x && /^[A-Za-z0-9_-]{1,128}$/.test(x);
  if (kind === 'c' && valid(a) && valid(b)) {
    // כפתור של שאלה ישנה, כשכבר נשאלה שאלה חדשה על הקבצים: לא מנחשים לאיזה תיק התכוונו
    if (heldId && link.held && link.held.id !== heldId && Date.now() - link.held.at.toMillis() < HELD_MS) {
      await showCases(id, link, `נשלחו עוד דברים מאז השאלה הזו. ${heldQuestion(link.held)}`, link.held.id);
      return;
    }
    return openCase(id, link, { orgId: a, caseId: b }, heldId);
  }
  // הוספת מסמכים מתיק אחר: בחירת יעד, בחירת מקור, ואישור
  if (kind === 'cg' && valid(a) && link.copy?.id === a && Date.now() - link.copy.at.toMillis() < OFFER_MS) return copyNow(id, link, link.copy);
  if ((kind === 'ct' || kind === 'cs') && valid(a)) {
    const { cases } = await listCases(link.uid);
    const to = cases.find((c) => c.caseId === a);
    const from = cases.find((c) => c.caseId === b);
    if (!to || (kind === 'cs' && !from) || from === to) {
      await sendText(link.chatId, 'אין לך גישה לתיק הזה מכאן.');
      return;
    }
    return offerCopy(id, link, cases, to, from);
  }
  if (kind === 'join') return askEmail(id, link);
  if (kind === 'cn') return sendText(link.chatId, 'בסדר, לא הוספתי כלום.');
  if (kind === 'keep') {
    await sendText(link.chatId, 'לא מחקתי כלום.');
    return;
  }
  if (kind === 'del' && link.guestOrg && a === link.guestOrg) {
    await deleteGuest(id, link.uid);
    await sendText(link.chatId, 'מחקתי את כל התיקים והמסמכים שלך. ההודעות והקבצים שבצ\'אט הזה נשארים בטלגרם, ואפשר למחוק אותם כאן.');
    return;
  }
  // שליחה חוזרת של הקובץ האחרון
  if (kind === 're' && valid(a) && link.last?.id === a && link.last.kind !== 'document') {
    const { orgId, caseId } = link.last;
    await db.doc(`orgs/${orgId}/cases/${caseId}/${link.last.kind}s/${a}`).update({ 'channel.sentAt': FieldValue.delete() });
    return deliverResult(link.last.kind, { orgId, caseId }, a);
  }
  if (kind === 'go' && valid(a) && link.pending?.id === a) return startDraft(id, a, true);
  if (kind === 'any' && valid(a) && link.pending?.id === a) return startDraft(id, a, true, true);
  if (kind === 'sd' && valid(a) && link.pending?.id === a && link.pending.sides?.[Number(b)]) return chooseSide(id, link, a, link.pending.sides[Number(b)]);
  if (kind === 'no' && valid(a) && link.pending?.id === a) {
    await patchLink(id, link.uid, { pending: FieldValue.delete() });
    await sendText(link.chatId, 'בסדר, לא הכנתי. אפשר לכתוב לי שוב מה צריך.');
    return;
  }
  // הודעה שלא היה ברור אם היא בקשה למסמך חדש או תיקון
  if ((kind === 'new' || kind === 'fix') && valid(a) && link.pending?.id === a) {
    const c = await caseFor(link.uid, link.pending);
    if (!c) return;
    return kind === 'new' ? proposeDraft(id, link, c, link.pending.instructions) : edit(id, link, c, link.pending.instructions, false);
  }
  if (kind === 'ec' && valid(a) && link.last?.id === a) {
    const c = await caseFor(link.uid, link.last);
    if (c) return edit(id, link, c, '', true);
  }
  if (kind !== 'terms') await sendText(link.chatId, 'הכפתור הזה כבר לא פעיל. אפשר לכתוב לי מה צריך.');
}

async function onText(id: string, link: Link, text: string): Promise<void> {
  if (await onAnswer(id, link, text)) return;
  // אחרי "תיקון מסמך" ההודעה היא התיקון עצמו, גם אם היא נשמעת כמו פקודה
  const cmd = pressed(text) ?? (link.awaitingRequest === 'edit' ? null : intent(text));
  if (cmd) return command(id, link, cmd, text);
  const c = await currentCase(id, link);
  if (!c) return holdAndAsk(id, link, { text });
  const p = link.pending;
  const said = p?.sides && !p.waiting && !link.awaitingRequest && sameCase(p, c) ? sideAnswer(text, p.sides) : null;
  if (p && said) return said.sure ? chooseSide(id, link, p.id, said.side) : confirmSide(id, link, p.id, said.side);
  return request(id, link, c, text);
}

/** נענתה השאלה מטעם מי לכתוב, ועכשיו מתחילים */
async function chooseSide(id: string, link: Link, pendingId: string, side: string): Promise<void> {
  if (await patchPending(id, link, pendingId, () => ({ 'pending.side': side }))) return startDraft(id, pendingId, true);
  await sendText(link.chatId, 'הבקשה הזו כבר לא פעילה. אפשר לכתוב לי שוב מה צריך.');
}

/** נכתב צד שלא הוצע: מאשרים אותו בלחיצה לפני שמתחילים */
async function confirmSide(id: string, link: Link, pendingId: string, side: string): Promise<void> {
  let n = 0;
  const ok = await patchPending(id, link, pendingId, (sides) => {
    n = sides.length;
    return { 'pending.sides': [...sides, side] };
  });
  if (ok) await sendText(link.chatId, `לכתוב את המסמך מטעם: ${side}?`, [[{ text: 'כן, להתחיל', data: `sd:${pendingId}:${n}` }, { text: 'לבטל', data: `no:${pendingId}` }]]);
}

/** עדכון הבקשה הממתינה, רק אם היא עדיין אותה בקשה ועדיין מחכה לתשובה מטעם מי לכתוב */
async function patchPending(id: string, link: Link, pendingId: string, patch: (sides: string[]) => Record<string, unknown>): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    const sides = l.get('pending.sides') as string[] | undefined;
    if (l.get('uid') !== link.uid || l.get('pending.id') !== pendingId || !sides) return false;
    tx.update(l.ref, patch(sides));
    return true;
  });
}

/** פעולה מהתפריט. מגיעה מכפתור, מפקודה או מבקשה במילים (ואז text הוא הבקשה). */
async function command(id: string, link: Link, cmd: Command, text: string): Promise<void> {
  const { chatId } = link;
  // בחירה בפעולה אחרת מבטלת את ההמתנה לתיאור של מסמך או תיקון
  if (link.awaitingRequest) await patchLink(id, link.uid, { awaitingRequest: FieldValue.delete() });
  if (cmd === 'join' && link.guestOrg) return askEmail(id, link);
  if (cmd === 'help' || cmd === 'join') return showMenu(id, link, HOW);
  if (cmd === 'human') return sendText(chatId, `לשיחה עם אדם אפשר לכתוב לנו: ${SUPPORT_EMAIL}\nלא צריך לשלוח במייל פרטים מהתיק.`);
  if (cmd === 'more') {
    return sendText(chatId, 'מה עוד אפשר לעשות:', [
      [button('איך זה עובד', 'help'), button('שיחה עם נציג', 'human')],
      ...(link.guestOrg ? [[button(MENU.join, 'join')]] : []),
      [button('מדיניות הפרטיות', 'privacy')],
      [link.guestOrg ? button('מחיקת כל המסמכים שלי', 'delete') : button('ניתוק הטלגרם מהחשבון', 'stop')],
    ]);
  }
  if (cmd === 'newCase') return openNewCase(id, link, text);
  if (cmd === 'copy') return startCopy(id, link, text);
  if (cmd === 'cases') {
    // נכתב שם של תיק אחד: עוברים אליו בלי לשאול
    const named = pressed(text) ? [] : mentions(text, (await listCases(link.uid)).cases);
    if (named.length === 1) return openCase(id, link, named[0].c);
    // עד שנבחר תיק, קובץ שנשלח מחכה ולא נשמר בתיק הקודם
    await patchLink(id, link.uid, { current: FieldValue.delete() });
    const only = await showCases(id, link, 'באיזה תיק עובדים?');
    if (only) await releaseHeld(id, link, only, undefined);
    return;
  }
  const c = await currentCase(id, link);
  if (cmd === 'docs') {
    const chosen = c ?? (await showCases(id, link, 'של איזה תיק?'));
    return chosen ? showDocs(id, link, chosen) : undefined;
  }
  if (cmd === 'status') {
    const chosen = c ?? (await showCases(id, link, 'על איזה תיק לבדוק?'));
    return chosen ? status(id, link, chosen) : undefined;
  }
  if (cmd === 'fix') {
    const last = c && link.last?.caseId === c.caseId ? link.last : undefined;
    if (!last) return sendText(chatId, NOTHING_TO_FIX);
    await patchLink(id, link.uid, { awaitingRequest: 'edit' });
    return sendText(chatId, `מה לתקן בקובץ "${last.name}"? אפשר לכתוב במילים פשוטות, למשל: "תוסיף סעיף על הוצאות" או "תקצר את הפתיחה".`);
  }
  await patchLink(id, link.uid, { awaitingRequest: true });
  await sendText(chatId, 'איזה מסמך צריך? אפשר לכתוב במילים פשוטות, למשל: "תשובה לתביעה, אני לא חייב את הכסף כי שילמתי".');
  if (!c) await showCases(id, link, 'ובאיזה תיק?');
}

async function openNewCase(id: string, link: Link, text: string): Promise<void> {
  if (!link.guestOrg) return sendText(link.chatId, `תיק חדש של חשבון פותחים באתר: ${siteUrl('/cases')}\nאחרי שפתחתם אותו, בוחרים "שיתוף" ומסמנים "עבודה על התיק דרך טלגרם".`);
  const name = pressed(text) ? '' : newCaseName(text);
  if (name) return createCase(id, link, name);
  await patchLink(id, link.uid, { awaitingCase: true });
  await sendText(link.chatId, 'איך לקרוא לתיק? למשל: "התביעה מול המוסך".');
}

async function createCase(id: string, link: Link, name: string): Promise<void> {
  const c = await newGuestCase(id, link, name.replace(/\s+/g, ' ').trim().slice(0, 100));
  if (!c) return sendText(link.chatId, `בלי חשבון אפשר לפתוח עד ${MAX_GUEST_CASES} תיקים.`);
  await choose(id, link, c);
  await sendText(link.chatId, `פתחתי תיק: ${c.title}\nעובדים עליו עכשיו. אין בו עדיין מסמכים.`, (await casesWithDocs(link, c)).length ? [[button('להוסיף מסמכים מתיק אחר', 'copy')]] : undefined);
}

// ---------- הוספת מסמכים מתיק אחר ----------

/** אישור ישן לא מעתיק: מאז אולי השתנה מי שותף בתיק */
const OFFER_MS = 30 * 60_000;

const docCount = (n: number) => (n === 1 ? 'מסמך אחד' : `${n} מסמכים`);

/** תיקים אחרים שיש בהם מסמכים שעוד לא בתיק הזה ואפשר להוסיף לתיק הזה. רק באותו ארגון, כדי שמסמך של משרד אחד לא יגיע לאחר. */
async function casesWithDocs(link: Link, to: CaseKey, cases?: CaseRef[]): Promise<Array<{ c: CaseRef; n: number }>> {
  const others = (cases ?? (await listCases(link.uid)).cases).filter((x) => x.orgId === to.orgId && !sameCase(x, to));
  const counts = await countNew(to, others);
  return others.map((c, i) => ({ c, n: counts[i] })).filter((x) => x.n);
}

async function startCopy(id: string, link: Link, text: string): Promise<void> {
  const { cases } = await listCases(link.uid);
  if (cases.length < 2) {
    return sendText(link.chatId, `יש לך כאן רק תיק אחד, ולכן אין מאיפה להוסיף מסמכים. לפתיחת תיק נוסף לוחצים "${MENU.newCase}".`);
  }
  const { to, from } = copyRoute(pressed(text) ? '' : text, cases, await currentCase(id, link));
  if (!to) {
    return sendText(link.chatId, 'לאיזה תיק להוסיף את המסמכים?', cases.filter((c) => c !== from).map((c) => [{ text: c.title, data: `ct:${c.caseId}${from ? `:${from.caseId}` : ''}` }]));
  }
  return offerCopy(id, link, cases, to, from);
}

/** מציג מה יועתק ומחכה לאישור. בלי תיק מקור, שואל מאיפה. */
async function offerCopy(id: string, link: Link, cases: CaseRef[], to: CaseRef, from?: CaseRef): Promise<void> {
  if (from && from.orgId !== to.orgId) return sendText(link.chatId, 'אפשר להוסיף מסמכים רק בין תיקים של אותו ארגון.');
  const options = from ? [] : await casesWithDocs(link, to, cases);
  if (!from && !options.length) return sendText(link.chatId, `אין בתיקים האחרים מסמכים שקראתי ושעוד לא נמצאים בתיק "${to.title}".`);
  const source = from ?? (options.length === 1 ? options[0].c : undefined);
  if (!source) {
    return sendText(link.chatId, `מאיזה תיק להוסיף מסמכים לתיק "${to.title}"?`, options.map(({ c, n }) => [{ text: `${c.title.slice(0, 40)} (${docCount(n)})`, data: `cs:${to.caseId}:${c.caseId}` }]));
  }
  const docs = await caseDocs(source);
  if (!docs.ready.length) return sendText(link.chatId, `בתיק "${source.title}" אין מסמכים שקראתי.${docs.reading ? ` עוד בקריאה: ${docs.reading}. אפשר לנסות שוב בעוד כמה דקות.` : ''}`);
  const offer = randomBytes(6).toString('hex');
  const key = (c: CaseRef): CaseKey => ({ orgId: c.orgId, caseId: c.caseId });
  await patchLink(id, link.uid, { copy: { id: offer, to: key(to), from: key(source), docs: docs.ready, at: Timestamp.now() } });
  await sendText(
    link.chatId,
    [
      `להוסיף לתיק "${to.title}" את כל המסמכים מהתיק "${source.title}"?`,
      `${docCount(docs.ready.length)}:\n${listDocs(docs)}`,
      ...(docs.reading ? [`עוד בקריאה, ולא יתווספו עכשיו: ${docs.reading}.`] : []),
      ...(docs.failed ? [`לא הצלחתי לקרוא, ולא יתווספו: ${docs.failed}.`] : []),
      `המסמכים יישארו גם בתיק "${source.title}".${link.guestOrg ? '' : ` מי שיש לו גישה לתיק "${to.title}" יוכל לראות אותם.`}`,
    ].join('\n\n'),
    [[{ text: 'כן, להוסיף', data: `cg:${offer}` }, { text: 'לא', data: 'cn' }]],
  );
}

async function copyNow(id: string, link: Link, offer: NonNullable<Link['copy']>): Promise<void> {
  const { from } = offer;
  const to = await caseFor(link.uid, offer.to);
  if (!to || !(await caseFor(link.uid, from))) return sendText(link.chatId, 'אין לך גישה לתיק הזה מכאן.');
  if ((await getUserLimits(link.uid)).blocked) return sendText(link.chatId, `השימוש שלך הושהה. אפשר לפנות ל-${SUPPORT_EMAIL}`);
  await sendText(link.chatId, 'מוסיף את המסמכים. זה יכול לקחת כמה דקות.');
  const allowed = async () => {
    const [l, a, b, limits, bot] = await Promise.all([loadLink(id), caseFor(link.uid, from), caseFor(link.uid, to), getUserLimits(link.uid), telegramSettings()]);
    return l.state === 'ok' && l.link.origin === link.origin && !!a && !!b && !limits.blocked && bot.enabled;
  };
  const r = await copyDocuments(link.uid, from, to, offer.docs, allowed);
  if (!(await allowed())) return sendText(link.chatId, 'הגישה לאחד התיקים הוסרה, ולכן עצרתי.');
  await choose(id, link, to);
  const now = await loadLink(id);
  const pending = now.state === 'ok' && now.link.pending && sameCase(now.link.pending, to) ? now.link.pending : undefined;
  await sendText(
    link.chatId,
    [
      r.added ? `הוספתי ${docCount(r.added)} לתיק "${to.title}".` : r.failed || r.left ? 'לא הצלחתי להוסיף מסמכים.' : `כל המסמכים כבר נמצאים בתיק "${to.title}".`,
      ...(r.added && r.existed ? [`${docCount(r.existed)} כבר היו בו.`] : []),
      ...(r.failed || r.left ? [`לא נוספו: ${r.failed + r.left}. אפשר לבקש שוב, ואמשיך רק עם מה שחסר.`] : []),
      'עובדים עליו עכשיו.',
    ].join('\n'),
    pending && !pending.waiting ? [[{ text: 'להכין עכשיו את המסמך שביקשתי', data: `go:${pending.id}` }]] : undefined,
  );
  // טיוטה שאושרה וחיכתה למסמך שחסר בתיק
  if (pending?.waiting) await startDraft(id, pending.id, false);
}

/** בקשה חופשית: מסמך חדש או תיקון של הקובץ האחרון */
async function request(id: string, link: Link, c: CaseRef, text: string): Promise<void> {
  const last = link.last?.caseId === c.caseId ? link.last : undefined;
  if (link.awaitingRequest) {
    await patchLink(id, link.uid, { awaitingRequest: FieldValue.delete() });
    return link.awaitingRequest === 'edit' && last ? edit(id, link, c, text, false) : proposeDraft(id, link, c, text);
  }
  setUsageContext({ orgId: c.orgId, uid: link.uid, feature: 'detect' });
  const inBudget = await checkBudget(c.orgId, link.uid).then(() => true, () => false);
  const action = await routeText(text, last?.name ?? null, inBudget);
  if (action === 'draft') return proposeDraft(id, link, c, text);
  if (action === 'edit') return edit(id, link, c, text, false);
  if (action === 'ask') return answer(id, link, c, text);
  if (action !== 'unclear') return command(id, link, action, text);
  const pid = randomBytes(6).toString('hex');
  await patchLink(id, link.uid, { pending: { id: pid, instructions: text, orgId: c.orgId, caseId: c.caseId } });
  await sendText(link.chatId, 'לא בטוח שהבנתי. מה לעשות?', [
    [{ text: 'להכין מסמך חדש', data: `new:${pid}` }],
    ...(last ? [[{ text: `לתקן את ${last.name}`, data: `fix:${pid}` }]] : []),
    [button('להראות מה אפשר לעשות', 'help')],
  ]);
}

/** לפני טיוטה מציגים את התיק ואת הבקשה ומחכים ללחיצה, כדי שלא ייכתב מסמך על התיק הלא נכון */
async function proposeDraft(id: string, link: Link, c: CaseRef, instructions: string): Promise<void> {
  if (instructions.trim().length < 10) {
    await patchLink(id, link.uid, { awaitingRequest: true });
    await sendText(link.chatId, 'אפשר לפרט קצת? איזה מסמך צריך, ומה חשוב שיהיה כתוב בו.');
    return;
  }
  if (await busy(link)) return;
  await checkUnit(c.orgId, link.uid, 'drafts');
  const pid = randomBytes(6).toString('hex');
  await patchLink(id, link.uid, { pending: { id: pid, instructions, orgId: c.orgId, caseId: c.caseId } });
  const docs = await caseDocs(c);
  const count = docs.ready.length + docs.reading;
  const sources =
    count + docs.failed === 0
      ? 'בתיק עוד אין מסמכים, אז אכתוב רק לפי מה שכתבת. אפשר גם לשלוח מסמכים קודם.'
      : [
          ...(docs.ready.length ? [`המסמכים שקראתי:\n${listDocs(docs)}`] : []),
          ...(docs.reading ? [`עוד בקריאה: ${docs.reading}. אחכה להם לפני שאתחיל.`] : []),
          ...(docs.failed ? [`לא הצלחתי לקרוא: ${docs.failed}. כדאי לשלוח אותם שוב.`] : []),
        ].join('\n');
  const others = await casesWithDocs(link, c);
  const elsewhere = others.length ? `\n\nבתיקים אחרים יש עוד מסמכים (${others.map((x) => `${x.c.title.slice(0, 40)}: ${x.n}`).join(', ')}). הם לא ישמשו כאן אם לא תוסיפו אותם.` : '';
  await sendText(
    link.chatId,
    `להכין מסמך חדש?\n\nתיק: ${c.title}\nהבקשה: ${instructions.length > 600 ? `${instructions.slice(0, 600)}…` : instructions}\n\n${sources}${elsewhere}`,
    [
      [{ text: 'כן, להכין', data: `go:${pid}` }, { text: 'לא', data: `no:${pid}` }],
      ...(others.length ? [[button('להוסיף קודם מסמכים מתיק אחר', 'copy')]] : []),
    ],
  );
}

const NOTHING_TO_FIX = 'אין לי כרגע קובץ פתוח לתיקון בתיק הזה. אפשר לשלוח לי לכאן את קובץ ה-Word, או לבקש מסמך חדש.';

/** בקשה אחת בכל פעם: תיקון שנשלח באמצע תיקון היה חל על הגרסה הישנה */
async function busy(link: Link): Promise<boolean> {
  const w = link.working;
  if (!w || Date.now() - w.at.toMillis() > 20 * 60_000) return false;
  const status = (await db.doc(w.path).get()).get('status');
  if (status !== 'queued' && status !== 'processing') return false;
  await sendText(link.chatId, 'אני עדיין עובד על הבקשה הקודמת. כשהקובץ יגיע, אפשר לבקש את הדבר הבא.');
  return true;
}

async function edit(id: string, link: Link, c: CaseRef, instructions: string, applyComments: boolean): Promise<void> {
  const last = link.last?.caseId === c.caseId ? link.last : undefined;
  if (!last) {
    await sendText(link.chatId, NOTHING_TO_FIX);
    return;
  }
  if (await busy(link)) return;
  const editId = await createEdit(
    link.uid,
    {
      orgId: c.orgId,
      caseId: c.caseId,
      source: { kind: last.kind, id: last.id },
      instructions,
      mode: 'track',
      withComments: true,
      applyComments,
      author: link.name || 'Lawtics',
    },
    { origin: link.origin },
  );
  await patchLink(id, link.uid, {
    pending: FieldValue.delete(),
    working: { path: `orgs/${c.orgId}/cases/${c.caseId}/edits/${editId}`, at: FieldValue.serverTimestamp() },
  });
  await sendText(link.chatId, `מתקן את "${last.name}" (תיק: ${c.title}). הקובץ עם התיקונים המסומנים יגיע לכאן בעוד כמה דקות.`);
}

async function onFile(id: string, link: Link, file: IncomingFile, text: string): Promise<void> {
  if (!fileType(file.name, file.mime)) {
    await sendText(link.chatId, `את "${file.name}" אני לא יודע לפתוח. אפשר לשלוח PDF, קובץ Word או צילום.`);
    return;
  }
  if (file.size > MAX_DOWNLOAD) {
    await sendText(link.chatId, `"${file.name}" גדול מדי לשליחה כאן (עד 20MB). ${link.guestOrg ? 'אפשר לחלק אותו לכמה קבצים.' : `אפשר להעלות אותו באתר: ${siteUrl('/cases')}`}`);
    return;
  }
  const c = await currentCase(id, link);
  if (!c) {
    await holdAndAsk(id, link, { file, ...(text ? { text } : {}) });
    return;
  }
  await saveFile(id, link, c, file);
  if (text) {
    const fresh = await loadLink(id);
    if (fresh.state === 'ok') await request(id, fresh.link, c, text);
  }
}

/** שמירת קובץ בתיק. הרשומה זהה להעלאה מהאתר, והעיבוד (סריקה וסיווג) מופעל מאותו טריגר. */
async function saveFile(id: string, link: Link, c: CaseRef, file: HeldFile): Promise<void> {
  const type = fileType(file.name, file.mime);
  if (!type) return;
  await checkUnit(c.orgId, link.uid, 'documents');
  const buf = await download(file.id);
  // ההורדה לוקחת זמן: בודקים שוב שהחיבור, הבוט והגישה לתיק עדיין פעילים
  const now = await loadLink(id);
  if (now.state !== 'ok' || now.link.origin !== link.origin || !(await telegramSettings()).enabled) throw new HttpsError('permission-denied', 'החיבור נותק, ולכן הקובץ לא נשמר.');
  if (!(await caseFor(link.uid, c))) throw new HttpsError('permission-denied', 'אין לך יותר גישה לתיק הזה מכאן.');
  const casePath = `orgs/${c.orgId}/cases/${c.caseId}`;
  const ref = db.collection(`${casePath}/documents`).doc();
  const storagePath = `${casePath}/documents/${ref.id}-telegram.${type.ext}`;
  await getStorage().bucket().file(storagePath).save(buf, { contentType: type.mime, resumable: false });
  await ref.set({
    name: file.name,
    storagePath,
    contentType: type.mime,
    size: buf.length,
    uploadedBy: link.uid,
    uploadedAt: FieldValue.serverTimestamp(),
    status: 'uploaded',
    channel: { origin: link.origin },
  });
  const word = type.mime === DOCX_MIME;
  if (word) await patchLink(id, link.uid, { last: { orgId: c.orgId, caseId: c.caseId, kind: 'document', id: ref.id, name: file.name } });
  const comments = word
    ? await readDocx(buf).then((d) => d.comments.filter((x) => !x.system && !x.replyTo).length, () => 0)
    : 0;
  await sendText(
    link.chatId,
    `שמרתי את "${file.name}" בתיק: ${c.title}${comments ? `\nיש בקובץ ${comments === 1 ? 'הערה אחת' : `${comments} הערות`}. לתקן לפי ההערות?` : ''}`,
    comments ? [[{ text: 'כן, לתקן לפי ההערות', data: `ec:${ref.id}` }]] : undefined,
  );
}

/** מה יש בתיק, מה נקרא, ובמה השתמשתי בקובץ האחרון שהכנתי */
async function showDocs(id: string, link: Link, c: CaseRef): Promise<void> {
  const docs = await caseDocs(c);
  const last = link.last?.caseId === c.caseId && link.last.kind !== 'document' ? link.last : undefined;
  const made = last ? (await db.doc(`orgs/${c.orgId}/cases/${c.caseId}/${last.kind}s/${last.id}`).get()).data() : undefined;
  const used = made ? usedNotes(made) : '';
  const parts = [
    `תיק: ${c.title}`,
    describeDocs(docs.all),
    ...(last && used ? [`בקובץ האחרון, "${last.name}":\n${used}`] : []),
  ];
  // הודעה עם המקלדת, כדי שכפתורים חדשים יופיעו גם בשיחות ישנות
  for (const t of splitText(parts.join('\n\n'))) await showMenu(id, link, t);
  // מסמכים שנשלחו לתיק אחר לא משמשים כאן, וקל לחשוב שהם נעלמו
  const others = await casesWithDocs(link, c);
  if (others.length) {
    await sendText(
      link.chatId,
      `בתיקים אחרים יש עוד מסמכים, והם לא ישמשו בתיק הזה. להוסיף אותם לתיק "${c.title}"?`,
      others.slice(0, 8).map((x) => [{ text: `מהתיק ${x.c.title.slice(0, 35)} (${docCount(x.n)})`, data: `cs:${c.caseId}:${x.c.caseId}` }]),
    );
  }
}

async function status(id: string, link: Link, c: CaseRef): Promise<void> {
  const docs = await caseDocs(c);
  const w = link.working;
  const running = w && w.path.startsWith(`orgs/${c.orgId}/cases/${c.caseId}/`) ? (await db.doc(w.path).get()).get('status') : '';
  await showMenu(
    id,
    link,
    [
      `תיק: ${c.title}`,
      `מסמכים שקראתי: ${docs.ready.length}`,
      ...(docs.reading ? [`עוד בקריאה: ${docs.reading}`] : []),
      ...(docs.failed ? [`לא הצלחתי לקרוא: ${docs.failed}`] : []),
      running === 'queued' || running === 'processing' ? 'אני עובד עכשיו על הבקשה האחרונה.' : 'אין בקשה שמחכה.',
      ...(link.last?.caseId === c.caseId ? [`הקובץ האחרון: ${link.last.name}`] : []),
      `לרשימת המסמכים לוחצים "${MENU.docs}".`,
    ].join('\n'),
  );
}
