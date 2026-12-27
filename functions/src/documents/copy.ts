import { createHash } from 'node:crypto';
import { getStorage } from 'firebase-admin/storage';
import { logger } from 'firebase-functions/v2';
import { auditInBatch } from '../lib/audit';
import { db, FieldValue } from '../lib/firebase';
import { deleteChunks } from './semantic';

interface Key {
  orgId: string;
  caseId: string;
}
export interface Copied {
  added: number;
  /** כבר היו בתיק היעד */
  existed: number;
  failed: number;
  /** לא הספקנו. בקשה חוזרת ממשיכה מהמקום שבו נעצרנו */
  left: number;
}

const PARALLEL = 3;
/** הודעה יכולה להתחיל עד 5 דקות אחרי שהפונקציה עלתה, והפונקציה נעצרת אחרי 9 */
const TIME_MS = 3 * 60_000;
/** אצווה אחת מוגבלת ל-500 כתיבות */
const MAX_EVENTS = 400;

/** טביעת אצבע של המסמך המקורי. נשמרת על העותק במקום הנתיב, כדי שמזהי התיק המקורי לא ייחשפו בתיק היעד */
const originOf = (d: FirebaseFirestore.DocumentSnapshot): string =>
  (d.get('copiedFrom') as string | undefined) ?? createHash('sha256').update(d.ref.path).digest('hex').slice(0, 32);

const nameAndSize = (d: FirebaseFirestore.DocumentSnapshot) => `${d.get('size')}|${d.get('name')}`;

const casePath = (k: Key) => `orgs/${k.orgId}/cases/${k.caseId}`;
const isReadable = (d: FirebaseFirestore.DocumentSnapshot) => d.get('status') === 'ready' && !!d.get('textPath');
/** קובץ זהה לפי שם וגודל נחשב קיים רק אם הוא נקרא. אחרת עותק שנכשל בתיק היעד היה מסתיר את העותק התקין. */
const idsOf = (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => new Set(docs.flatMap((d) => [originOf(d), ...(isReadable(d) ? [nameAndSize(d)] : [])]));
const isNew = (d: FirebaseFirestore.DocumentSnapshot, have: Set<string>) => !have.has(originOf(d)) && !have.has(nameAndSize(d));

/** כמה מסמכים שנקראו יש בכל תיק אחר, שעוד לא נמצאים בתיק הזה */
export async function countNew(to: Key, others: Key[]): Promise<number[]> {
  if (!others.length) return [];
  const load = (k: Key) => db.collection(`${casePath(k)}/documents`).select('status', 'textPath', 'name', 'size', 'copiedFrom').get();
  const [target, ...rest] = await Promise.all([to, ...others].map(load));
  const have = idsOf(target.docs);
  return rest.map((s) => s.docs.filter((d) => isReadable(d) && isNew(d, have)).length);
}

/**
 * מעתיק מתיק לתיק באותו ארגון את המסמכים שכבר נקראו, עם הטקסט, הסיווג והאינדקס. אין קריאה חוזרת,
 * ולכן גם אין ניצול של מכסה. המקור לא משתנה: טיוטות קודמות בתיק ההוא ממשיכות להפנות למסמכים שלהן.
 * מועתקים רק המסמכים שהמשתמש ראה ואישר (ids). allowed נבדק לפני כל מסמך, כדי שהסרת גישה באמצע תעצור את ההעתקה.
 */
export async function copyDocuments(uid: string, from: Key, to: Key, ids: string[], allowed: () => Promise<boolean>): Promise<Copied> {
  if (from.orgId !== to.orgId || from.caseId === to.caseId) throw new Error('documents are copied only between two cases of one org');
  const [source, target] = await Promise.all([db.collection(`${casePath(from)}/documents`).get(), db.collection(`${casePath(to)}/documents`).get()]);
  const have = idsOf(target.docs);
  const readable = source.docs.filter((d) => ids.includes(d.id) && isReadable(d));
  const queue = readable.filter((d) => isNew(d, have));
  const res: Copied = { added: 0, existed: readable.length - queue.length, failed: 0, left: 0 };
  const until = Date.now() + TIME_MS;
  let stopped = false;
  const worker = async () => {
    while (!stopped && Date.now() < until) {
      const d = queue.shift();
      if (!d) return;
      if (!(await allowed().catch(() => false))) {
        stopped = true;
        queue.unshift(d);
        return;
      }
      try {
        await copyOne(uid, d, from, to);
        res.added++;
      } catch (err) {
        logger.error('document copy failed', { orgId: to.orgId, caseId: to.caseId, err: String(err).slice(0, 300) });
        res.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  res.left = queue.length;
  return res;
}

async function copyOne(uid: string, d: FirebaseFirestore.QueryDocumentSnapshot, fromKey: Key, toKey: Key): Promise<void> {
  const [from, to] = [casePath(fromKey), casePath(toKey)];
  const origin = originOf(d);
  // מזהה קבוע: לחיצה כפולה לא יוצרת שני עותקים
  const id = `c${origin}`;
  const bucket = getStorage().bucket();
  const old = String(d.get('storagePath') ?? '');
  const prefix = `${from}/documents/${d.id}-`;
  if (!old.startsWith(prefix) || old.slice(prefix.length).includes('/')) throw new Error('storage path outside the case');
  const storagePath = `${to}/documents/${id}-${old.slice(prefix.length)}`;
  const textPath = `${to}/generated/text/${id}.txt`;
  const protocolPath = `${to}/generated/protocol/${id}.json`;
  const protocol = d.get('protocol') as Record<string, unknown> | undefined;
  await Promise.all([
    bucket.file(old).copy(bucket.file(storagePath)),
    bucket.file(`${from}/generated/text/${d.id}.txt`).copy(bucket.file(textPath)),
    ...(protocol ? [bucket.file(`${from}/generated/protocol/${d.id}.json`).copy(bucket.file(protocolPath))] : []),
  ]);
  const data = d.data();
  // קישורים לתיק המקורי ולשיחה שממנה המסמך הגיע לא עוברים
  for (const k of ['versionOf', 'version', 'channel', 'indexedAt', 'indexedChunks', 'updatedAt']) delete data[k];
  const ref = db.doc(`${to}/documents/${id}`);
  const events = await db.collection(`${from}/timeline`).where('sourceDocId', '==', d.id).limit(MAX_EVENTS).get();
  // המסמך, ציר הזמן והרישום ביומן נכתבים יחד: אין עותק חלקי, ואין עותק שלא נרשם
  const write = db.batch();
  write.create(ref, {
    ...data,
    storagePath,
    textPath,
    ...(protocol ? { protocol: { ...protocol, path: protocolPath } } : {}),
    uploadedBy: uid,
    uploadedAt: FieldValue.serverTimestamp(),
    copiedFrom: origin,
  });
  events.docs.forEach((e, i) => write.set(db.doc(`${to}/timeline/${id}-${i}`), { ...e.data(), sourceDocId: id }));
  auditInBatch(write, toKey.orgId, { action: 'document.copied', actorUid: uid, caseId: toKey.caseId, details: { targetId: id, fromCaseId: fromKey.caseId } });
  await write.commit();

  // חיפוש לפי משמעות: כשל כאן לא מפיל את המסמך, ואפשר להשלים אותו מהחיפוש
  if (!d.get('indexedAt')) return;
  try {
    const chunks = await db.collection(`${from}/chunks`).where('docId', '==', d.id).get();
    for (let i = 0; i < chunks.docs.length; i += 200) {
      const batch = db.batch();
      for (const c of chunks.docs.slice(i, i + 200)) batch.set(db.doc(`${to}/chunks/${id}_${c.get('n')}`), { ...c.data(), docId: id });
      await batch.commit();
    }
    await ref.update({ indexedAt: FieldValue.serverTimestamp(), indexedChunks: chunks.size });
  } catch (err) {
    logger.error('copied document not indexed', { err: String(err).slice(0, 300) });
    await deleteChunks(to, id).catch(() => undefined);
  }
}
