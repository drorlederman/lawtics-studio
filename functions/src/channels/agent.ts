import { randomBytes, randomUUID } from 'node:crypto';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError, onRequest } from 'firebase-functions/v2/https';
import { REGION } from '../config';
import { createEdit } from '../editing/edits';
import { readDocx } from '../editing/ooxml';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { deleteGuest, sweepGuests } from '../lib/guests';
import { consumeQuota } from '../lib/quota';
import { checkUnit, countMessage, getTrial, QuotaError } from '../lib/quotas';
import { checkBudget, setUsageContext } from '../lib/usage';
import { deliverResult, usedNotes } from './deliver';
import { DOCX_MIME, fileType } from './files';
import { createGuest, MAX_GUEST_CASES, newGuestCase, offerGuest, redeemCode, sendCode, sendQuota } from './guest';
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
  type Incoming,
  type IncomingFile,
  type TgUpdate,
} from './telegram';
import { caseDocs, describeDocs, listDocs, startDraft } from './waiting';

const SUPPORT_EMAIL = 'info@lawtics.co.il';
const MENU = { draft: 'מסמך חדש', cases: 'החלפת תיק', status: 'מה המצב?', docs: 'המסמכים שלי', human: 'נציג', newCase: 'תיק חדש', join: 'פתיחת חשבון', wipe: 'מחיקת הכול' } as const;
const menuFor = (link: Link) =>
  link.guestOrg
    ? [[MENU.draft, MENU.docs], [MENU.status, MENU.cases], [MENU.newCase, MENU.join], [MENU.wipe]]
    : [[MENU.draft, MENU.docs], [MENU.status, MENU.cases], [MENU.human]];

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
    `${hello}הטלגרם הזה מחובר לחשבון:\n${email}\n\nאם זה לא החשבון שלך, אל תמשיכו. שלחו /stop כדי לנתק.\n\n${TERMS}`,
    [[{ text: 'זה החשבון שלי, ואני מסכים/ה', data: termsData(origin) }]],
  );
}

const HOW = [
  'איך זה עובד:',
  '1. שולחים לכאן מסמכים או צילומים, והם נשמרים בתיק.',
  '2. כותבים איזה מסמך צריך, למשל: "צריך תשובה לתביעה".',
  '3. מקבלים קובץ Word. רוצים לשנות? כותבים מה, והתיקונים יסומנו בקובץ.',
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

export async function handle(msg: Incoming): Promise<void> {
  // כיבוי הבוט חל גם על הודעות שכבר בתור
  if (!(await telegramSettings()).enabled) return;
  const id = linkId('telegram', msg.chatId);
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
      await sendText(msg.chatId, 'יש כאן מסמכים ששמרת בלי חשבון, ולכן עוד לא חיברתי. כדי להעביר אותם לחשבון שלך לוחצים "פתיחת חשבון" וכותבים את המייל של החשבון. אם אין בהם צורך, מוחקים אותם עם /delete ואז פותחים שוב את הקישור.', [[{ text: 'פתיחת חשבון', data: 'join' }]]);
      return;
    }
    if (done.state === 'other-account') {
      await sendText(msg.chatId, 'הטלגרם הזה כבר מחובר לחשבון אחר, ולכן לא שיניתי כלום. אם רוצים להחליף חשבון, שולחים /stop ואז פותחים שוב את הקישור.');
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
      await sendMenu(msg.chatId, HOW, menuFor(l.link));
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
      await sendText(msg.chatId, 'השימוש בלי חשבון מושהה כרגע. אפשר לפתוח חשבון ולהעביר אליו את המסמכים, או למחוק אותם עם /delete.', [[{ text: 'פתיחת חשבון', data: 'join' }]]);
      return;
    }
  }
  await countMessage(link.uid);
  if (!link.termsAt) {
    if (msg.button?.data === termsData(link.origin)) {
      await acceptTerms(id, link.uid);
      await sendMenu(msg.chatId, HOW, menuFor(link));
      await showCases(id, link, 'באיזה תיק עובדים?');
      return;
    }
    const email = await accountEmail(link.uid, link.authTime);
    if (email) await askTerms(msg.chatId, email, link.origin);
    return;
  }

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
  const command = text.startsWith('/') || (Object.values(MENU) as string[]).includes(text);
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
  const title = text.replace(/\s+/g, ' ').trim().slice(0, 100);
  const c = await newGuestCase(id, link, title);
  await patchLink(id, link.uid, clear);
  if (!c) {
    await sendText(link.chatId, `בלי חשבון אפשר לפתוח עד ${MAX_GUEST_CASES} תיקים.`);
    return true;
  }
  await choose(id, link, c);
  await sendText(link.chatId, `פתחתי תיק: ${c.title}\nעובדים עליו עכשיו.`);
  return true;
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
    // אם הבחירה תיכשל באמצע, הקובץ הבא לא יישמר בתיק הקודם
    await patchLink(id, link.uid, { current: FieldValue.delete() });
    const c = await caseFor(link.uid, { orgId: a, caseId: b });
    if (!c) {
      await sendText(link.chatId, 'אין לך גישה לתיק הזה מכאן.');
      return;
    }
    await choose(id, link, c);
    await sendText(link.chatId, `עובדים על התיק: ${c.title}`);
    return releaseHeld(id, link, c, heldId);
  }
  if (kind === 'join') return askEmail(id, link);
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
  const { chatId } = link;
  if (await onAnswer(id, link, text)) return;
  if (link.guestOrg && (text === MENU.join || text === '/join')) return askEmail(id, link);
  if (link.guestOrg && (text === MENU.newCase || text === '/newcase')) {
    await patchLink(id, link.uid, { awaitingCase: true, awaitingRequest: FieldValue.delete() });
    await sendText(chatId, 'איך לקרוא לתיק? למשל: "התביעה מול המוסך".');
    return;
  }
  if (text === MENU.cases || text === '/cases') {
    // עד שנבחר תיק, קובץ שנשלח מחכה ולא נשמר בתיק הקודם
    await patchLink(id, link.uid, { current: FieldValue.delete() });
    const only = await showCases(id, link, 'באיזה תיק עובדים?');
    if (only) await releaseHeld(id, link, only, undefined);
    return;
  }
  if (text === MENU.human || text === '/human') {
    await sendText(chatId, `לשיחה עם אדם אפשר לכתוב לנו: ${SUPPORT_EMAIL}\nלא צריך לשלוח במייל פרטים מהתיק.`);
    return;
  }
  if (text === '/start' || text === '/help') {
    await sendMenu(chatId, HOW, menuFor(link));
    return;
  }
  const askDraft = text === MENU.draft || text === '/new';
  const c = await currentCase(id, link);
  if (text === MENU.docs || text === '/docs' || asksForDocs(text)) {
    const chosen = c ?? (await showCases(id, link, 'של איזה תיק?'));
    return chosen ? showDocs(link, chosen) : undefined;
  }
  if (text === MENU.status || text === '/status') {
    const chosen = c ?? (await showCases(id, link, 'על איזה תיק לבדוק?'));
    return chosen ? status(link, chosen) : undefined;
  }
  if (askDraft) {
    await patchLink(id, link.uid, { awaitingRequest: true });
    await sendText(chatId, 'איזה מסמך צריך? אפשר לכתוב במילים פשוטות, למשל: "תשובה לתביעה, אני לא חייב את הכסף כי שילמתי".');
    if (!c) await showCases(id, link, 'ובאיזה תיק?');
    return;
  }
  if (!c) {
    await holdAndAsk(id, link, { text });
    return;
  }
  return request(id, link, c, text);
}

/** בקשה חופשית: מסמך חדש או תיקון של הקובץ האחרון */
async function request(id: string, link: Link, c: CaseRef, text: string): Promise<void> {
  const last = link.last?.caseId === c.caseId ? link.last : undefined;
  if (link.awaitingRequest) {
    await patchLink(id, link.uid, { awaitingRequest: FieldValue.delete() });
    return proposeDraft(id, link, c, text);
  }
  setUsageContext({ orgId: c.orgId, uid: link.uid, feature: 'detect' });
  const inBudget = await checkBudget(c.orgId, link.uid).then(() => true, () => false);
  const action = await routeText(text, last?.name ?? null, inBudget);
  if (action === 'draft') return proposeDraft(id, link, c, text);
  if (action === 'edit') return edit(id, link, c, text, false);
  const pid = randomBytes(6).toString('hex');
  await patchLink(id, link.uid, { pending: { id: pid, instructions: text, orgId: c.orgId, caseId: c.caseId } });
  await sendText(link.chatId, 'לא בטוח שהבנתי. מה לעשות?', [
    [{ text: 'להכין מסמך חדש', data: `new:${pid}` }],
    ...(last ? [[{ text: `לתקן את ${last.name}`, data: `fix:${pid}` }]] : []),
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
  await sendText(
    link.chatId,
    `להכין מסמך חדש?\n\nתיק: ${c.title}\nהבקשה: ${instructions.length > 600 ? `${instructions.slice(0, 600)}…` : instructions}\n\n${sources}`,
    [[{ text: 'כן, להכין', data: `go:${pid}` }, { text: 'לא', data: `no:${pid}` }]],
  );
}

/** בקשה אחת בכל פעם: תיקון שנשלח באמצע תיקון היה חל על הגרסה הישנה */
async function busy(link: Link): Promise<boolean> {
  const w = link.working;
  if (!w || Date.now() - w.at.toMillis() > 15 * 60_000) return false;
  const status = (await db.doc(w.path).get()).get('status');
  if (status !== 'queued' && status !== 'processing') return false;
  await sendText(link.chatId, 'אני עדיין עובד על הבקשה הקודמת. כשהקובץ יגיע, אפשר לבקש את הדבר הבא.');
  return true;
}

async function edit(id: string, link: Link, c: CaseRef, instructions: string, applyComments: boolean): Promise<void> {
  const last = link.last?.caseId === c.caseId ? link.last : undefined;
  if (!last) {
    await sendText(link.chatId, 'עוד אין קובץ לתקן בתיק הזה. אפשר לשלוח לי קובץ Word, או לבקש מסמך חדש.');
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

/** שאלה בכתב על המסמכים, במקום לחיצה על הכפתור */
export const asksForDocs = (text: string) => text.length < 60 && /^(אילו|איזה|מה ה)\s*(מסמכים|קבצים)(\s.*)?\s(יש|נמצאים|קראת|אצלך|בתיק|שמרת)/.test(text);

/** מה יש בתיק, מה נקרא, ובמה השתמשתי בקובץ האחרון שהכנתי */
async function showDocs(link: Link, c: CaseRef): Promise<void> {
  const docs = await caseDocs(c);
  const last = link.last?.caseId === c.caseId && link.last.kind !== 'document' ? link.last : undefined;
  const made = last ? (await db.doc(`orgs/${c.orgId}/cases/${c.caseId}/${last.kind}s/${last.id}`).get()).data() : undefined;
  const used = made ? usedNotes(made) : '';
  // מסמכים שנשלחו לתיק אחר לא משמשים כאן, וקל לחשוב שהם נעלמו
  const others = (await listCases(link.uid)).cases.filter((x) => !sameCase(x, c));
  const counts = await Promise.all(others.map((x) => db.collection(`orgs/${x.orgId}/cases/${x.caseId}/documents`).count().get()));
  const elsewhere = others.map((x, i) => ({ title: x.title, n: counts[i].data().count })).filter((x) => x.n);
  const parts = [
    `תיק: ${c.title}`,
    describeDocs(docs.all), 
    ...(elsewhere.length
      ? [`בתיקים אחרים יש עוד מסמכים, והם לא ישמשו בתיק הזה:\n${elsewhere.map((x) => `• ${x.title.slice(0, 80)}: ${x.n === 1 ? 'מסמך אחד' : `${x.n} מסמכים`}`).join('\n')}\nלמעבר ביניהם לוחצים "${MENU.cases}".`]
      : []),
    ...(last && used ? [`בקובץ האחרון, "${last.name}":\n${used}`] : []),
  ];
  // הודעה עם המקלדת, כדי שכפתורים חדשים יופיעו גם בשיחות ישנות
  for (const t of splitText(parts.join('\n\n'))) await sendMenu(link.chatId, t, menuFor(link));
}

async function status(link: Link, c: CaseRef): Promise<void> {
  const docs = await caseDocs(c);
  const w = link.working;
  const running = w && w.path.startsWith(`orgs/${c.orgId}/cases/${c.caseId}/`) ? (await db.doc(w.path).get()).get('status') : '';
  await sendMenu(
    link.chatId,
    [
      `תיק: ${c.title}`,
      `מסמכים שקראתי: ${docs.ready.length}`,
      ...(docs.reading ? [`עוד בקריאה: ${docs.reading}`] : []),
      ...(docs.failed ? [`לא הצלחתי לקרוא: ${docs.failed}`] : []),
      running === 'queued' || running === 'processing' ? 'אני עובד עכשיו על הבקשה האחרונה.' : 'אין בקשה שמחכה.',
      ...(link.last?.caseId === c.caseId ? [`הקובץ האחרון: ${link.last.name}`] : []),
      `לרשימת המסמכים לוחצים "${MENU.docs}".`,
    ].join('\n'),
    menuFor(link),
  );
}
