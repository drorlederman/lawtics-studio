import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { writeAudit } from '../lib/audit';
import { db, FieldValue } from '../lib/firebase';
import { checkUnit, isGuest } from '../lib/quotas';
import { sideOf } from '../drafting/side';
import type { UsedSource } from '../drafting/sources';
import { caseFor, linkByOrigin, patchLink, siteUrl, telegramSettings, type CaseKey, type ChannelOrigin } from './store';
import { MAX_SEND, sendFile, sendText } from './telegram';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export const REMINDER = 'המסמך נכתב בבינה מלאכותית ואינו ייעוץ משפטי. האחריות לבדוק אותו עם עורך דין לפני שימוש היא שלך.';

const FAILURES: Record<string, string> = {
  budget: 'תקציב השימוש נוצל, ולכן עצרתי. הבקשה לא נספרה. אפשר לפנות ל-info@lawtics.co.il',
  refused: 'לא הצלחתי להכין את המסמך הזה. אפשר לנסח את הבקשה אחרת.',
  'too-long': 'זה יצא ארוך מדי בשביל בקשה אחת, ולכן עצרתי. אפשר לבקש דבר ממוקד יותר, או לחלק את התיקונים לכמה הודעות. הבקשה הזו לא נספרה.',
  'model-quota': 'המערכת עמוסה עכשיו. כדאי לנסות שוב בעוד כמה דקות.',
  'not-docx': 'זה לא קובץ Word תקין. אפשר לתקן רק קובצי DOCX.',
  'sources-unread': 'לא הצלחתי לקרוא את המסמכים שבתיק, ולכן לא כתבתי. כדאי לשלוח אותם שוב, כקובץ PDF או כצילום ברור.',
  'wrong-side': 'בבדיקה שאחרי הכתיבה ראיתי שהמסמך יצא לטובת הצד הלא נכון, ולכן לא שלחתי אותו. אפשר לבקש שוב, ולכתוב במפורש מטעם מי ועל איזה מסמך עונים.',
  'too-large': 'הקובץ גדול מדי לתיקון.',
  'no-comments': 'לא מצאתי בקובץ הערות פתוחות לביצוע.',
};
const failureText = (code: unknown) => FAILURES[String(code)] ?? 'משהו השתבש ולא הצלחתי לסיים. הבקשה לא נספרה, ואפשר לנסות שוב.';

export const fileName = (name: string) => `${name.replace(/[\\/:*?"<>|\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'מסמך'}.docx`;

/** הטקסט שמלווה את הקובץ (עד 1024 תווים בטלגרם, ולכן התקציר נחתך) */
export function caption(kind: 'draft' | 'edit', d: Record<string, unknown>, caseTitle: string): string {
  const title = caseTitle.slice(0, 120);
  if (kind === 'draft') {
    const side = sideOf(d);
    return [
      `הטיוטה מוכנה: ${String(d.docType || 'מסמך משפטי').slice(0, 120)}`,
      ...(side ? [`נכתבה מטעם: ${side}`] : []),
      `תיק: ${title}`,
      '',
      REMINDER,
      '',
      'רוצים לשנות משהו, או לשאול על הטיוטה? פשוט כתבו לי.',
    ].join('\n');
  }
  const applied = Number(d.applied ?? 0);
  const failed = Number(d.failedCount ?? 0);
  return [
    applied === 1 ? 'סימנתי בקובץ שינוי אחד.' : `סימנתי בקובץ ${applied} שינויים.`,
    ...(failed ? [`לא הצלחתי להכניס: ${failed}. כדאי לבדוק באתר.`] : []),
    `תיק: ${title}`,
    ...(d.summary ? ['', String(d.summary).slice(0, 500)] : []),
    '',
    'ב-Word, בלשונית "סקירה", אפשר לקבל או לדחות כל שינוי.',
    REMINDER,
  ].join('\n');
}

const bullets = (v: unknown) => ((v ?? []) as string[]).map((x) => `• ${String(x).slice(0, 70)}`);

/** באילו מסמכים השתמשתי ומה לא נכלל. ריק כשלא נרשם (טיוטות ישנות, הגהה בלבד). */
export function usedNotes(d: Record<string, unknown>): string {
  const used = (d.usedSources ?? []) as UsedSource[];
  const unread = bullets(d.unreadSources);
  const twice = bullets(d.duplicateSources);
  const line = (u: UsedSource) =>
    `• ${u.title.slice(0, 70)}${u.target ? ' (המסמך שעליו עניתי)' : ''}${u.percent < 100 ? ` - ארוך מדי, השתמשתי רק ב-${u.percent}% הראשונים` : ''}`;
  return [
    ...(used.length ? [`המסמכים שהשתמשתי בהם:\n${used.map(line).join('\n')}`] : d.usedSources ? ['לא השתמשתי באף מסמך מהתיק.'] : []),
    ...(unread.length ? [`לא הצלחתי לקרוא, ולכן לא השתמשתי:\n${unread.join('\n')}`] : []),
    ...(twice.length ? [`נשלחו פעמיים, ולכן השתמשתי בעותק אחד:\n${twice.join('\n')}`] : []),
  ].join('\n\n');
}

/** טיוטה שיצאה דלה */
export function thinNote(d: Record<string, unknown>): string {
  if (!d.thin) return '';
  return `שימו לב: חסר בטיוטה הזו הרבה תוכן${d.refunded ? ', ולכן לא ספרתי אותה' : ''}. כדאי לשלוח את המסמכים החסרים או לפרט יותר, ואז לבקש ${d.refunded ? 'מסמך חדש' : 'להשלים אותה'}.`;
}

/** מה קרה בסבב הביקורת. ריק בטיוטות שנכתבו לפני שהיה כזה. */
export function reviewNote(d: Record<string, unknown>): string {
  const r = d.review as { done: boolean; changes: string[] } | undefined;
  if (!r) return '';
  if (!r.done) {
    const side = typeof d.side === 'string' && d.side ? ` במיוחד צריך לוודא שהיא כתובה לטובת ${d.side}.` : '';
    return `לא הספקתי לעבור על הטיוטה פעם שנייה, ולכן כדאי לבדוק אותה ביתר זהירות.${side}`;
  }
  if (!r.changes.length) return 'עברתי על הטיוטה פעם שנייה מול המסמכים, ולא מצאתי מה לתקן.';
  const shown = r.changes.slice(0, 6).map((x) => `• ${x.slice(0, 200)}`);
  if (r.changes.length > shown.length) shown.push(`• ועוד ${r.changes.length - shown.length}`);
  return `עברתי על הטיוטה פעם שנייה מול המסמכים, ותיקנתי:\n${shown.join('\n')}`;
}

/** דברים שכדאי לבדוק בטיוטה, בהודעה נפרדת */
export function openPoints(d: Record<string, unknown>): string {
  const draft = (d.draft ?? {}) as { openIssues?: string[]; citations?: unknown[] };
  const issues = (draft.openIssues ?? []).slice(0, 8).map((x) => `• ${String(x).slice(0, 300)}`);
  if (draft.citations?.length) issues.push('• ההפניות לחוק ולפסיקה לא אומתו. צריך לבדוק שכל אחת קיימת ונכונה.');
  return issues.length ? `מה לבדוק או להשלים בטיוטה:\n${issues.join('\n')}` : '';
}

/**
 * שולח טיוטה או עריכה שהסתיימה, רק לחשבון שביקש אותה ורק אם עדיין מותר לו.
 * כשל בשליחה לא משנה את התוצאה: הקובץ נשאר בתיק באתר.
 */
export async function deliverResult(kind: 'draft' | 'edit', key: CaseKey, id: string): Promise<void> {
  const casePath = `orgs/${key.orgId}/cases/${key.caseId}`;
  const ref = db.doc(`${casePath}/${kind}s/${id}`);
  try {
    const snap = await ref.get();
    const origin = snap.get('channel') as ChannelOrigin | undefined;
    const uid = snap.get('createdBy') as string;
    const status = snap.get('status') as string;
    if (!origin || (status !== 'ready' && status !== 'failed')) return;
    if (!(await telegramSettings()).enabled) return;
    const l = await linkByOrigin(origin);
    if (!l || l.link.uid !== uid) return;
    const c = await caseFor(uid, key);
    if (!c) return;
    const { chatId } = l.link;
    if (l.link.working?.path === ref.path) await patchLink(l.id, uid, { working: FieldValue.delete() });

    if (status === 'failed') {
      await sendText(chatId, `${failureText(snap.get('processingError'))}${snap.get('refunded') === true ? ' הוא לא נספר במכסה.' : ''}`);
      return;
    }
    // טריגר שרץ פעמיים לא שולח פעמיים
    const first = await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (!cur.exists || cur.get('channel.sentAt')) return false;
      tx.update(ref, { 'channel.sentAt': FieldValue.serverTimestamp() });
      // נרשם לפני השליחה, כמו הורדה באתר
      writeAudit(key.orgId, {
        action: kind === 'draft' ? 'draft.sent' : 'edit.sent',
        actorUid: uid,
        caseId: key.caseId,
        details: { targetId: id, channel: 'telegram' },
      }, tx);
      return true;
    });
    if (!first) return;

    const data = snap.data() ?? {};
    const name = String(kind === 'draft' ? data.docType || 'מסמך משפטי' : data.sourceName || 'מסמך').replace(/^(עריכה של |טיוטה: )+/, '');
    const [buf] = await getStorage().bucket().file(`${casePath}/generated/${kind}s/${id}.docx`).download();
    await patchLink(l.id, uid, { last: { ...key, kind, id, name: name.slice(0, 200) } });
    if (buf.length > MAX_SEND) {
      await sendText(chatId, `הקובץ מוכן, אבל הוא גדול מדי לשליחה כאן.${isGuest(uid) ? ' אפשר לפתוח חשבון עם /join ולהוריד אותו באתר.' : ` הוא מחכה בתיק: ${siteUrl('/cases')}`}`);
      return;
    }
    // ההורדה לוקחת זמן: בודקים שוב רגע לפני שהקובץ יוצא
    const allowed = async () => (await telegramSettings()).enabled && (await linkByOrigin(origin))?.link.uid === uid && !!(await caseFor(uid, key));
    if (!(await allowed())) return;
    try {
      await sendFile(chatId, buf, fileName(kind === 'draft' ? name : `${name} - עם תיקונים`), DOCX, caption(kind, data, c.title));
    } catch (err) {
      logger.error('channel file send failed', { kind, ...key, id, err: String(err).slice(0, 300) });
      await sendText(chatId, 'הקובץ מוכן, אבל השליחה לכאן נכשלה.', [[{ text: 'לשלוח שוב', data: `re:${id}` }]]);
      return;
    }
    for (const note of [usedNotes(data), kind === 'draft' ? [thinNote(data), reviewNote(data), openPoints(data)].filter(Boolean).join('\n\n') : '']) {
      if (note && (await allowed())) await sendText(chatId, note);
    }
    if (isGuest(uid)) {
      const left = await checkUnit(key.orgId, uid, 'edits').then((x) => x.left ?? 0, () => 0);
      await sendText(
        chatId,
        left > 0 ? `סבבי תיקונים שנשארו: ${left}. אפשר לכתוב כמה תיקונים בהודעה אחת.` : 'סבבי התיקונים בלי חשבון נוצלו לחודש הזה. אפשר גם לפתוח חשבון, והמסמכים שלך יעברו אליו.',
        left > 0 ? undefined : [[{ text: 'פתיחת חשבון', data: 'join' }]],
      );
    }
  } catch (err) {
    logger.error('channel delivery failed', { kind, ...key, id, err: String(err).slice(0, 300) });
  }
}
