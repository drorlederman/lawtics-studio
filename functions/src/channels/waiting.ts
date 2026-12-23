import { logger } from 'firebase-functions/v2';
import { HttpsError } from 'firebase-functions/v2/https';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { QuotaError } from '../lib/quotas';
import { sendQuota } from './guest';
import { createDraft } from '../drafting/drafts';
import { caseFor, linkByOrigin, linkRef, loadLink, patchLink, telegramSettings, type CaseKey, type ChannelOrigin, type PendingDraft } from './store';
import { sendText } from './telegram';

const MAX_SOURCES = 30;
/** מסמך שנתקע בעיבוד לא מעכב את הטיוטה יותר מזה */
const STUCK_MS = 15 * 60_000;

export interface CaseDocs {
  ready: string[];
  reading: number;
  failed: number;
}

export async function caseDocs(key: CaseKey): Promise<CaseDocs> {
  const s = await db.collection(`orgs/${key.orgId}/cases/${key.caseId}/documents`).select('status', 'uploadedAt').get();
  const at = (d: FirebaseFirestore.DocumentSnapshot) => (d.get('uploadedAt') as Timestamp | undefined)?.toMillis?.() ?? 0;
  const docs = [...s.docs].sort((a, b) => at(b) - at(a));
  const active = (d: FirebaseFirestore.DocumentSnapshot) => ['uploaded', 'processing'].includes(d.get('status')) && Date.now() - at(d) < STUCK_MS;
  return {
    ready: docs.filter((d) => d.get('status') === 'ready').map((d) => d.id),
    reading: docs.filter(active).length,
    failed: docs.filter((d) => d.get('status') === 'failed').length,
  };
}

/** לוקח את הבקשה הממתינה פעם אחת בלבד, גם אם לחצו פעמיים או ששני מסמכים הסתיימו יחד */
async function claimPending(id: string, uid: string, pendingId: string): Promise<PendingDraft | null> {
  return db.runTransaction(async (tx) => {
    const l = await tx.get(linkRef(id));
    const p = l.get('pending') as PendingDraft | undefined;
    if (!l.exists || l.get('uid') !== uid || p?.id !== pendingId) return null;
    tx.update(l.ref, { pending: FieldValue.delete() });
    return p;
  });
}

/** מתחיל את הטיוטה שאושרה, או מחכה אם יש מסמכים שעוד נקראים */
export async function startDraft(id: string, pendingId: string, announceWait: boolean): Promise<void> {
  const l = await loadLink(id);
  if (l.state !== 'ok' || l.link.pending?.id !== pendingId) return;
  const { uid, chatId, pending } = l.link;
  // קודם מסמנים שמחכים ורק אז בודקים, כדי שמסמך שמסתיים בדיוק עכשיו לא יתפספס
  const marked = await db.runTransaction(async (tx) => {
    const cur = await tx.get(linkRef(id));
    // בקשה חדשה שהחליפה את זו בינתיים עוד לא אושרה
    if (!cur.exists || cur.get('uid') !== uid || cur.get('pending.id') !== pendingId) return false;
    tx.update(cur.ref, { 'pending.waiting': true });
    return true;
  });
  if (!marked) return;
  const docs = await caseDocs(pending);
  if (docs.reading) {
    if (announceWait) await sendText(chatId, 'אני עדיין קורא את המסמכים ששלחת. אתחיל לכתוב מיד כשאסיים. אם זה מתעכב יותר מרבע שעה, אפשר ללחוץ "מה המצב?".');
    return;
  }
  const p = await claimPending(id, uid, pendingId);
  if (!p) return;
  const c = await caseFor(uid, p);
  if (!c) {
    await sendText(chatId, 'אין לך יותר גישה לתיק הזה מכאן.');
    return;
  }
  try {
    const draftId = await createDraft(
      uid,
      { orgId: p.orgId, caseId: p.caseId, sourceDocIds: docs.ready.slice(0, MAX_SOURCES), examples: [], instructions: p.instructions, useStyle: true },
      { origin: l.link.origin },
    );
    await patchLink(id, uid, {
      working: { path: `orgs/${p.orgId}/cases/${p.caseId}/drafts/${draftId}`, at: FieldValue.serverTimestamp() },
    });
    const notes = [
      ...(docs.ready.length > MAX_SOURCES ? [`בתיק יש ${docs.ready.length} מסמכים. אני משתמש ב-${MAX_SOURCES} האחרונים.`] : []),
      ...(docs.failed ? [`מסמכים שלא הצלחתי לקרוא ולא ייכללו: ${docs.failed}.`] : []),
    ];
    await sendText(chatId, ['התחלתי לכתוב. זה לוקח כמה דקות, והקובץ יגיע לכאן.', ...notes].join('\n'));
  } catch (err) {
    if (err instanceof QuotaError) return sendQuota(chatId, err);
    if (!(err instanceof HttpsError)) throw err;
    await sendText(chatId, err.message);
  }
}

/** נקרא כשמסמך בתיק סיים עיבוד, מהאתר או מהערוץ */
export async function documentFinished(key: CaseKey, docId: string): Promise<void> {
  try {
    if (!(await telegramSettings()).enabled) return;
    const d = await db.doc(`orgs/${key.orgId}/cases/${key.caseId}/documents/${docId}`).get();
    const origin = d.get('channel') as ChannelOrigin | undefined;
    const unreadable = d.get('status') === 'failed' || (d.get('status') === 'ready' && !d.get('textPath'));
    const l = origin && unreadable ? await linkByOrigin(origin) : null;
    if (l && l.link.uid === d.get('uploadedBy') && (await caseFor(l.link.uid, key))) {
      await sendText(
        l.link.chatId,
        ['budget', 'user-quota', 'quota'].includes(d.get('processingError'))
          ? 'המסמך נשמר, אבל מכסת השימוש נגמרה ולא קראתי אותו.'
          : `לא הצלחתי לקרוא את "${String(d.get('name') ?? '').slice(0, 100)}". אם זה צילום, כדאי לצלם שוב באור טוב ומקרוב.`,
      );
    }
    // טיוטות שאושרו וחיכו למסמכים של התיק הזה
    const waiting = await db.collection('channelLinks').where('pending.caseId', '==', key.caseId).get();
    for (const w of waiting.docs) {
      const p = w.get('pending') as PendingDraft;
      if (p.waiting && p.orgId === key.orgId) await startDraft(w.id, p.id, false);
    }
  } catch (err) {
    logger.error('channel document notice failed', { ...key, docId, err: String(err).slice(0, 300) });
  }
}
