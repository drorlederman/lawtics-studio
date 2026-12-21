import { createHash } from 'node:crypto';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import { getStorage } from 'firebase-admin/storage';
import { defineString } from 'firebase-functions/params';
import { z } from 'zod';
import { ENFORCE_APP_CHECK, REGION, isEmulator } from '../config';
import { db, FieldValue } from '../lib/firebase';
import { writeAudit } from '../lib/audit';
import { getMember, parse, requireUser } from '../lib/guard';
import { canEditCase, isActive } from '../lib/roles';
import { requireQuota } from '../lib/quota';
import { requireBudget, setUsageContext, trackModelUsage } from '../lib/usage';
import { terms } from './textsearch';

/**
 * חיפוש סמנטי (לפי משמעות) בתוך התיק ובכל התיקים שלמשתמש יש גישה אליהם.
 * הטקסט נחתך לקטעים, כל קטע מקבל וקטור (embedding) מ-Vertex AI באירופה, והווקטורים נשמרים
 * בתת-אוסף chunks של התיק. הלקוח לא קורא את האוסף ישירות: החיפוש רץ בשרת אחרי בדיקת הרשאה לכל תיק.
 */

export const EMBED_MODEL = defineString('EMBED_MODEL', { default: 'text-multilingual-embedding-002' });
export const EMBED_REGION = defineString('EMBED_REGION', { default: 'europe-west4' });
export const DIM = 768;

const CHUNK_CHARS = 1200;
const OVERLAP = 150;
const MAX_CHUNKS_PER_DOC = 400;
const BATCH = 20;
const MAX_CASES = 30;

export interface Chunk {
  n: number;
  page?: number;
  text: string;
}

/** חיתוך לקטעים לפי עמודים (\f) ופסקאות, עם חפיפה קטנה כדי שמשפט שנחתך לא ילך לאיבוד */
export function chunkText(text: string): Chunk[] {
  const out: Chunk[] = [];
  const pages = text.replace(/\r\n?/g, '\n').split('\f');
  const paged = pages.length > 1;
  pages.forEach((pageText, pi) => {
    const pieces: string[] = [];
    for (const para of pageText.split('\n').map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)) {
      for (let i = 0; i < para.length; i += CHUNK_CHARS) pieces.push(para.slice(i, i + CHUNK_CHARS));
    }
    let buf = '';
    const push = () => {
      if (buf.trim()) out.push({ n: out.length, ...(paged ? { page: pi + 1 } : {}), text: buf.trim() });
    };
    for (const piece of pieces) {
      if (buf && buf.length + piece.length + 1 > CHUNK_CHARS) {
        push();
        buf = buf.slice(-OVERLAP);
      }
      buf = buf ? `${buf} ${piece}` : piece;
    }
    push();
  });
  return out.filter((c) => c.text.length >= 3).slice(0, MAX_CHUNKS_PER_DOC).map((c, n) => ({ ...c, n }));
}

/** וקטור דטרמיניסטי לאמולטור: שק מילים מגובב, כדי לבדוק את הזרימה בלי Vertex */
export function fakeEmbedding(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const t of terms(text.slice(0, 5000)).concat(text.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}]/gu, '')).filter((w) => w.length > 1))) {
    const h = createHash('sha1').update(t).digest();
    v[h.readUInt16BE(0) % DIM] += 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** טקסט התיקים לא יוצא מאירופה: אזור שאינו ברשימה נדחה גם אם הוגדר בטעות */
const EU_REGIONS = new Set(['europe-west1', 'europe-west2', 'europe-west3', 'europe-west4', 'europe-west6', 'europe-west8', 'europe-west9', 'europe-north1', 'europe-central2', 'europe-southwest1']);

async function accessToken(): Promise<string> {
  const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
  });
  if (!res.ok) throw new Error(`metadata token ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

type Task = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

export async function embed(texts: string[], task: Task): Promise<number[][]> {
  if (isEmulator()) return texts.map(fakeEmbedding);
  const project = process.env.GCLOUD_PROJECT ?? JSON.parse(process.env.FIREBASE_CONFIG ?? '{}').projectId;
  const region = EMBED_REGION.value();
  if (!EU_REGIONS.has(region)) throw new Error(`EMBED_REGION ${region} is not an allowed EU region`);
  const url = `https://${region}-aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/publishers/google/models/${EMBED_MODEL.value()}:predict`;
  const token = await accessToken();
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const body = {
      instances: texts.slice(i, i + BATCH).map((content) => ({ content, task_type: task })),
      parameters: { autoTruncate: true, outputDimensionality: DIM },
    };
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (res.status !== 429 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    if (!res?.ok) {
      const code = ((await res?.json().catch(() => null)) as { error?: { status?: string } } | null)?.error?.status ?? '';
      throw new Error(`embedding failed (${res?.status} ${code})`);
    }
    const data = (await res.json()) as { predictions: Array<{ embeddings: { values: number[] } }> };
    out.push(...data.predictions.map((p) => p.embeddings.values));
    const chars = body.instances.reduce((n, x) => n + x.content.length, 0);
    await trackModelUsage(EMBED_MODEL.value(), { input_tokens: Math.ceil(chars / 4), output_tokens: 0 });
  }
  return out;
}

/** אינדוקס מסמך: מוחק קטעים קודמים וכותב חדשים. נקרא מעיבוד המסמך ומאינדוקס חוזר של תיק */
export async function indexDocument(casePath: string, docId: string, text: string): Promise<number> {
  await deleteChunks(casePath, docId);
  const chunks = chunkText(text);
  if (!chunks.length) return 0;
  const vectors = await embed(chunks.map((c) => c.text), 'RETRIEVAL_DOCUMENT');
  for (let i = 0; i < chunks.length; i += 400) {
    const batch = db.batch();
    chunks.slice(i, i + 400).forEach((c, k) => {
      batch.set(db.doc(`${casePath}/chunks/${docId}_${c.n}`), {
        docId,
        n: c.n,
        ...(c.page ? { page: c.page } : {}),
        text: c.text,
        embedding: FieldValue.vector(vectors[i + k]),
      });
    });
    await batch.commit();
  }
  try {
    await db.doc(`${casePath}/documents/${docId}`).update({ indexedAt: FieldValue.serverTimestamp(), indexedChunks: chunks.length });
  } catch (err) {
    // המסמך נמחק בזמן האינדוקס: מוחקים את הקטעים שנכתבו, כדי שטקסט של מסמך מחוק לא יישאר
    await deleteChunks(casePath, docId);
    throw err;
  }
  return chunks.length;
}

export async function deleteChunks(casePath: string, docId: string): Promise<void> {
  const old = await db.collection(`${casePath}/chunks`).where('docId', '==', docId).select().get();
  for (let i = 0; i < old.docs.length; i += 400) {
    const batch = db.batch();
    old.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export interface SemanticHit {
  caseId: string;
  caseTitle: string;
  docId: string;
  docTitle: string;
  page?: number;
  snippet: string;
  score: number;
}

async function searchOneCase(casePath: string, vector: number[], limit: number) {
  const snap = await db
    .collection(`${casePath}/chunks`)
    .findNearest({ vectorField: 'embedding', queryVector: vector, limit, distanceMeasure: 'COSINE', distanceResultField: '_distance' })
    .get();
  return snap.docs.map((d) => ({
    docId: d.get('docId') as string,
    page: d.get('page') as number | undefined,
    text: d.get('text') as string,
    // מרחק קוסינוס 0..2 -> ציון דמיון 0..1
    score: Math.max(0, 1 - (d.get('_distance') as number) / 2),
  }));
}

/**
 * חיפוש לפי משמעות. scope=case: בתיק אחד; scope=all: בכל התיקים בארגון שיש למשתמש גישה אליהם.
 * מתוך כל מסמך מוחזר הקטע הקרוב ביותר בלבד.
 */
export const semanticSearch = onCall(
  { region: REGION, memory: '512MiB', enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const input = parse(
      z.object({ orgId: id, caseId: id.optional(), query: z.string().trim().min(2).max(500) }),
      req.data,
    );
    const member = await getMember(input.orgId, user.uid);
    if (!isActive(member)) throw new HttpsError('permission-denied', 'אין הרשאה בארגון');

    // חומות סיניות: רק תיקים שיש למשתמש רשומת גישה בהם
    let caseIds: string[];
    if (input.caseId) {
      const access = await db.doc(`orgs/${input.orgId}/cases/${input.caseId}/access/${user.uid}`).get();
      if (!access.exists) throw new HttpsError('permission-denied', 'אין הרשאה לתיק');
      caseIds = [input.caseId];
    } else {
      const acc = await db.collectionGroup('access').where('uid', '==', user.uid).get();
      caseIds = acc.docs
        .map((d) => d.ref.path.split('/'))
        .filter((p) => p.length === 6 && p[0] === 'orgs' && p[1] === input.orgId && p[2] === 'cases' && p[4] === 'access' && p[5] === user.uid)
        .map((p) => p[3]);
    }
    await requireQuota(user.uid, 'semanticSearch');
    await requireBudget(input.orgId, user.uid);
    setUsageContext({ orgId: input.orgId, uid: user.uid, feature: 'documents' });
    if (!caseIds.length) {
      await writeAudit(input.orgId, { action: 'case.searched', actorUid: user.uid, details: { semantic: true, cases: [] } });
      return { results: [], truncated: false, unindexed: 0 };
    }
    const unindexed = input.caseId ? await unindexedCount(`orgs/${input.orgId}/cases/${input.caseId}`) : 0;

    // תיקים פעילים קודם, עד תקרה
    const caseSnaps = await db.getAll(...caseIds.map((c) => db.doc(`orgs/${input.orgId}/cases/${c}`)));
    const cases = caseSnaps
      .filter((s) => s.exists)
      .sort((a, b) => (b.get('updatedAt')?.toMillis?.() ?? 0) - (a.get('updatedAt')?.toMillis?.() ?? 0));
    const searched = cases.slice(0, MAX_CASES);
    // נרשם בלי תוכן החיפוש עצמו, אבל עם התיקים שנסרקו (לבדיקת חומות סיניות)
    await writeAudit(input.orgId, {
      action: 'case.searched',
      actorUid: user.uid,
      ...(input.caseId ? { caseId: input.caseId } : {}),
      details: { semantic: true, ...(input.caseId ? {} : { cases: searched.map((c) => c.id) }) },
    });

    const [vector] = await embed([input.query], 'RETRIEVAL_QUERY');
    let raw: Array<{ caseId: string; caseTitle: string } & Awaited<ReturnType<typeof searchOneCase>>[number]>;
    try {
      const per = await Promise.all(
        searched.map(async (c) =>
          (await searchOneCase(c.ref.path, vector, input.caseId ? 30 : 8)).map((h) => ({ ...h, caseId: c.id, caseTitle: String(c.get('title') ?? '') })),
        ),
      );
      raw = per.flat();
    } catch (err) {
      logger.error('semantic search failed', { err: String(err) });
      if (/index/i.test(String(err))) throw new HttpsError('failed-precondition', 'אינדקס החיפוש עדיין נבנה. נסו שוב בעוד כמה דקות.');
      throw new HttpsError('internal', 'החיפוש נכשל');
    }

    // הקטע הטוב ביותר לכל מסמך
    const best = new Map<string, (typeof raw)[number]>();
    for (const h of raw) {
      const k = `${h.caseId}/${h.docId}`;
      if (!best.has(k) || best.get(k)!.score < h.score) best.set(k, h);
    }
    const top = [...best.values()].sort((a, b) => b.score - a.score).slice(0, 20);
    const docSnaps = top.length ? await db.getAll(...top.map((h) => db.doc(`orgs/${input.orgId}/cases/${h.caseId}/documents/${h.docId}`))) : [];
    const results: SemanticHit[] = top
      .map((h, i) => ({ h, d: docSnaps[i] }))
      .filter(({ d }) => d.exists)
      .map(({ h, d }) => ({
        caseId: h.caseId,
        caseTitle: h.caseTitle,
        docId: h.docId,
        docTitle: String(d.get('title') || d.get('name') || ''),
        ...(h.page ? { page: h.page } : {}),
        snippet: h.text.length > 400 ? `${h.text.slice(0, 400)}…` : h.text,
        score: Math.round(h.score * 100) / 100,
      }));
    return { results, truncated: cases.length > searched.length, unindexed };
  },
);

/** הכנת מסמכים קיימים לחיפוש סמנטי (מסמכים שעובדו לפני שהתכונה נוספה) */
export const indexCase = onCall(
  { region: REGION, memory: '1GiB', timeoutSeconds: 540, enforceAppCheck: !isEmulator() && ENFORCE_APP_CHECK.value() },
  async (req) => {
    const user = requireUser(req);
    const input = parse(z.object({ orgId: id, caseId: id }), req.data);
    const casePath = `orgs/${input.orgId}/cases/${input.caseId}`;
    const [member, access] = await Promise.all([getMember(input.orgId, user.uid), db.doc(`${casePath}/access/${user.uid}`).get()]);
    if (!canEditCase(member, access.get('role'))) throw new HttpsError('permission-denied', 'אין הרשאת עריכה בתיק');
    await requireQuota(user.uid, 'reprocess');
    await requireBudget(input.orgId, user.uid);
    setUsageContext({ orgId: input.orgId, uid: user.uid, feature: 'documents' });

    const docs = await db.collection(`${casePath}/documents`).where('status', '==', 'ready').get();
    const pending = docs.docs.filter((d) => !d.get('indexedAt') && typeof d.get('textPath') === 'string');
    const bucket = getStorage().bucket();
    let indexed = 0;
    const deadline = Date.now() + 480_000;
    for (const d of pending) {
      if (Date.now() > deadline) break;
      const path = d.get('textPath') as string;
      if (!path.startsWith(`${casePath}/generated/text/`)) continue;
      try {
        const [buf] = await bucket.file(path).download();
        await indexDocument(casePath, d.id, buf.toString('utf8'));
        indexed++;
      } catch (err) {
        logger.error('index failed', { casePath, docId: d.id, err: String(err) });
      }
    }
    return { indexed, remaining: pending.length - indexed };
  },
);

/** כמה מסמכים מוכנים בתיק עוד לא אונדקסו (לכפתור "הכנה לחיפוש") */
export async function unindexedCount(casePath: string): Promise<number> {
  const docs = await db.collection(`${casePath}/documents`).where('status', '==', 'ready').select('indexedAt', 'textPath').get();
  return docs.docs.filter((d) => !d.get('indexedAt') && d.get('textPath')).length;
}
