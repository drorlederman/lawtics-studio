import { logger } from 'firebase-functions/v2';
import { HttpsError } from 'firebase-functions/v2/https';
import { db, FieldValue, Timestamp } from '../lib/firebase';
import { QuotaError } from '../lib/quotas';
import { sendQuota } from './guest';
import { createHash } from 'node:crypto';
import { createDraft } from '../drafting/drafts';
import { findKeyDoc, type KeyDoc } from '../drafting/keydoc';
import { readText } from '../drafting/sources';
import { checkBudget, setUsageContext } from '../lib/usage';
import { caseFor, linkByOrigin, linkRef, loadLink, patchLink, saveSide, telegramSettings, type CaseKey, type ChannelOrigin, type PendingDraft } from './store';
import { sendText } from './telegram';

const MAX_SOURCES = 30;
/** מסמך שנתקע בעיבוד לא מעכב את הטיוטה יותר מזה */
const STUCK_MS = 15 * 60_000;

const HEAD_CHARS = 1500;
/** כמה מסמכים נבדקים כדי למצוא את המסמך שעליו עונים */
const MAX_CHECKED = 60;

export interface CaseDocs {
  /** מסמכים שיש להם טקסט. מסמך שהעיבוד שלו הסתיים בלי טקסט נחשב כזה שלא נקרא */
  ready: string[];
  names: Record<string, string>;
  types: Record<string, string>;
  reading: number;
  failed: number;
  all: DocItem[];
}

export type DocState = 'read' | 'partial' | 'reading' | 'failed';
export interface DocItem {
  title: string;
  /** שם הקובץ כפי שנשלח. הכותרת נקבעת לפי התוכן, ובלי שם הקובץ קשה לזהות אותו */
  file: string;
  state: DocState;
  pages: number;
  missing: string;
}

/** כל המסמכים בתיק, עם מה שקרה לכל אחד */
export function describeDocs(items: DocItem[]): string {
  if (!items.length) return 'אין עדיין מסמכים בתיק. אפשר לשלוח לכאן קובץ או צילום.';
  const line = (d: DocItem) =>
    [
      `• ${d.title.slice(0, 80)}`,
      ...(d.file && d.file !== d.title ? [`קובץ: ${d.file.slice(0, 60)}`] : []),
      ...(d.pages ? [d.pages === 1 ? 'עמוד אחד' : `${d.pages} עמ'`] : []),
      ...(d.state === 'partial' ? [`לא נקראו עמודים ${d.missing}`] : []),
    ].join(' | ');
  const group = (head: string, states: DocState[]) => {
    const g = items.filter((d) => states.includes(d.state));
    return g.length ? [`${head} (${g.length}):\n${g.map(line).join('\n')}`] : [];
  };
  return [...group('קראתי, וישמשו לכתיבה', ['read', 'partial']), ...group('עוד בקריאה', ['reading']), ...group('לא הצלחתי לקרוא, ולא ישמשו. כדאי לשלוח שוב', ['failed'])].join('\n\n');
}

export async function caseDocs(key: CaseKey): Promise<CaseDocs> {
  const s = await db.collection(`orgs/${key.orgId}/cases/${key.caseId}/documents`).select('status', 'uploadedAt', 'textPath', 'title', 'name', 'docType', 'pageCount', 'extraction.note').get();
  const at = (d: FirebaseFirestore.DocumentSnapshot) => (d.get('uploadedAt') as Timestamp | undefined)?.toMillis?.() ?? 0;
  const docs = [...s.docs].sort((a, b) => at(b) - at(a));
  const active = (d: FirebaseFirestore.DocumentSnapshot) => ['uploaded', 'processing'].includes(d.get('status')) && Date.now() - at(d) < STUCK_MS;
  const missing = (d: FirebaseFirestore.DocumentSnapshot) => /^missing-pages:(.+)$/.exec(String(d.get('extraction.note') ?? ''))?.[1] ?? '';
  const read = docs.filter((d) => d.get('status') === 'ready' && d.get('textPath'));
  const state = (d: FirebaseFirestore.DocumentSnapshot): DocState =>
    d.get('status') === 'ready' && d.get('textPath') ? (missing(d) ? 'partial' : 'read') : active(d) ? 'reading' : 'failed';
  return {
    all: docs.map((d) => ({
      title: String(d.get('title') || d.get('name') || 'מסמך'),
      file: String(d.get('name') ?? ''),
      state: state(d),
      pages: Number(d.get('pageCount') ?? 0),
      missing: missing(d),
    })),
    ready: read.map((d) => d.id),
    names: Object.fromEntries(read.map((d) => [d.id, String(d.get('title') || d.get('name') || 'מסמך')])),
    types: Object.fromEntries(read.map((d) => [d.id, String(d.get('docType') ?? '')])),
    reading: docs.filter(active).length,
    failed: docs.filter((d) => d.get('status') === 'failed' || (d.get('status') === 'ready' && !d.get('textPath'))).length,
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

/** שמות המסמכים, לתצוגה בהודעה */
export function listDocs(docs: CaseDocs, ids = docs.ready): string {
  const shown = ids.slice(0, MAX_SOURCES).map((x) => `• ${docs.names[x].slice(0, 70)}`);
  return [...shown, ...(ids.length > MAX_SOURCES ? [`ועוד ${ids.length - MAX_SOURCES}`] : [])].join('\n');
}

async function keyDoc(uid: string, p: PendingDraft, docs: CaseDocs, side: string): Promise<KeyDoc> {
  setUsageContext({ orgId: p.orgId, uid, feature: 'detect' });
  if (!(await checkBudget(p.orgId, uid).then(() => true, () => false))) return { missing: '' };
  const heads = await Promise.all(
    docs.ready.slice(0, MAX_CHECKED).map(async (x) => ({
      id: x,
      title: docs.names[x],
      docType: docs.types[x],
      head: ((await readText(`orgs/${p.orgId}/cases/${p.caseId}/generated/text/${x}.txt`).catch(() => null)) ?? '').slice(0, HEAD_CHARS),
    })),
  );
  return findKeyDoc(p.instructions, heads, side);
}

/**
 * מתחיל את הטיוטה שאושרה, או מחכה אם יש מסמכים שעוד נקראים.
 * אם חסר המסמך שעליו עונים, מבקשים אותו לפני שמנצלים את המכסה. anyway: המשתמש בחר להמשיך בלעדיו.
 */
export async function startDraft(id: string, pendingId: string, announceWait: boolean, anyway = false): Promise<void> {
  const l = await loadLink(id);
  if (l.state !== 'ok' || l.link.pending?.id !== pendingId) return;
  const { uid, chatId, pending } = l.link;
  // קודם מסמנים שמחכים ורק אז בודקים, כדי שמסמך שמסתיים בדיוק עכשיו לא יתפספס
  const marked = await db.runTransaction(async (tx) => {
    const cur = await tx.get(linkRef(id));
    // בקשה חדשה שהחליפה את זו בינתיים עוד לא אושרה
    if (!cur.exists || cur.get('uid') !== uid || cur.get('pending.id') !== pendingId) return false;
    tx.update(cur.ref, { 'pending.waiting': true, ...(anyway ? { 'pending.anyway': true } : {}) });
    return true;
  });
  if (!marked) return;
  const docs = await caseDocs(pending);
  if (docs.reading) {
    if (announceWait) await sendText(chatId, 'אני עדיין קורא את המסמכים ששלחת. אתחיל לכתוב מיד כשאסיים. אם זה מתעכב יותר מרבע שעה, אפשר ללחוץ "מה המצב?".');
    return;
  }
  const caseDoc = await db.doc(`orgs/${pending.orgId}/cases/${pending.caseId}`).get();
  // שופט לא כותב מטעם צד
  const judicial = caseDoc.get('track') === 'judicial';
  const represents = String(caseDoc.get('represents') ?? '');
  const side = judicial ? '' : pending.side || represents;
  const go = anyway || pending.anyway === true;
  const state = createHash('sha256').update([...docs.ready].sort().join()).digest('hex').slice(0, 16);
  if (!go && !announceWait && pending.asked === state) return;
  const allowed = !!(await caseFor(uid, pending));
  // לחיצה חוזרת באותו מצב מקבלת את אותה תשובה, בלי לשלם שוב על הבדיקה
  const again = !go && pending.asked === state && pending.missing;
  const key: KeyDoc = again ? { missing: again } : allowed ? await keyDoc(uid, pending, docs, side) : { missing: '' };
  // הבדיקה לוקחת זמן: מוודאים שוב שהגישה לתיק עדיין פעילה לפני ששולחים שמות מסמכים או מתחילים
  const c = await caseFor(uid, pending);
  if (c && key.missing && !go) {
    const ask = await db.runTransaction(async (tx) => {
      const cur = await tx.get(linkRef(id));
      if (cur.get('uid') !== uid || cur.get('pending.id') !== pendingId || cur.get('pending.anyway')) return false;
      if (!announceWait && cur.get('pending.asked') === state) return false;
      tx.update(cur.ref, { 'pending.asked': state, 'pending.missing': key.missing });
      return true;
    });
    if (ask) {
      await sendText(
        chatId,
        [
          `כדי לכתוב מסמך טוב חסר לי: ${key.missing}.`,
          docs.ready.length ? `אלה המסמכים שקראתי בתיק:\n${listDocs(docs)}` : 'עוד אין בתיק מסמך שהצלחתי לקרוא.',
          ...(docs.failed ? [`מסמכים שלא הצלחתי לקרוא: ${docs.failed}. אם הוא ביניהם, כדאי לשלוח אותו שוב.`] : []),
          'אפשר לשלוח אותו לכאן, ואתחיל לכתוב מיד כשאקרא אותו.',
        ].join('\n\n'),
        [[{ text: 'להמשיך בלעדיו', data: `any:${pendingId}` }, { text: 'לבטל', data: `no:${pendingId}` }]],
      );
    }
    return;
  }
  // מסמך מטעם הצד הלא נכון לא שווה כלום, ולכן שואלים לפני שמנצלים את המכסה. עד לתשובה לא ממשיכים לבד.
  const sides = key.sides;
  if (c && sides && !side && !judicial) {
    const ask = await db.runTransaction(async (tx) => {
      const cur = await tx.get(linkRef(id));
      if (cur.get('uid') !== uid || cur.get('pending.id') !== pendingId || cur.get('pending.side')) return false;
      tx.update(cur.ref, { 'pending.sides': sides, 'pending.waiting': false });
      return true;
    });
    if (ask) await sendText(chatId, 'לפני שאני מתחיל: מטעם מי לכתוב את המסמך?\n\nבוחרים כאן, או כותבים. למשל: "מטעם הנתבעת".', [...sides.map((s, i) => [{ text: s, data: `sd:${pendingId}:${i}` }]), [{ text: 'לבטל', data: `no:${pendingId}` }]]);
    return;
  }
  const p = await claimPending(id, uid, pendingId);
  if (!p) return;
  if (!c) {
    await sendText(chatId, 'אין לך יותר גישה לתיק הזה מכאן.');
    return;
  }
  const target = key.targetId;
  const used = [...(target ? [target] : []), ...docs.ready.filter((x) => x !== target)].slice(0, MAX_SOURCES);
  try {
    const draftId = await createDraft(
      uid,
      { orgId: p.orgId, caseId: p.caseId, sourceDocIds: used, ...(target ? { targetDocId: target } : {}), examples: [], instructions: p.instructions, useStyle: true, ...(side ? { side } : {}) },
      { origin: l.link.origin },
    );
    await patchLink(id, uid, {
      working: { path: `orgs/${p.orgId}/cases/${p.caseId}/drafts/${draftId}`, at: FieldValue.serverTimestamp() },
    });
    // מה שאושר בלחיצה נשמר לתיק, כדי שלא ישאלו שוב
    if (side && !represents) await saveSide(uid, p, side);
    const notes = [
      ...(side ? [`אני כותב מטעם: ${side}.`] : []),
      ...(used.length ? [`\nהמסמכים שאני משתמש בהם:\n${listDocs(docs, used)}`] : []),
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
