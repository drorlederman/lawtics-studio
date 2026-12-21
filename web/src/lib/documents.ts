'use client';

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
} from 'firebase/firestore';
import { deleteObject, getBlob, ref, uploadBytesResumable } from 'firebase/storage';
import { call, firebase } from './firebase';
import { caseOfPath, recordAccess } from './audit';
import type { Track } from './types';

export type DocStatus = 'uploaded' | 'processing' | 'ready' | 'failed';

export interface CaseDocument {
  id: string;
  name: string;
  title?: string;
  storagePath: string;
  contentType: string;
  size: number;
  uploadedBy: string;
  uploadedAt?: Timestamp;
  status: DocStatus;
  docType?: string;
  docDate?: string; // YYYY-MM-DD
  party?: string;
  topics?: string[];
  summary?: string;
  pageCount?: number;
  processingError?: string;
  processingErrorDetail?: string;
  classificationError?: string;
  extraction?: { method: string; chars: number; note?: string };
  manualOverride?: boolean;
  /** פרוטוקול שפוענח לדוברים, עמודים ושורות */
  protocol?: {
    path: string;
    pages: number;
    segments: number;
    speakers: { name: string; count: number }[];
    witnesses: string[];
    printedPages: boolean;
    lineNumbers: 'printed' | 'counted';
  };
  versionOf?: string; // מזהה המסמך הראשון בשרשרת הגרסאות
  version?: number;
}

export const STATUS_LABELS: Record<DocStatus, string> = {
  uploaded: 'הועלה',
  processing: 'בעיבוד',
  ready: 'מוכן',
  failed: 'העיבוד נכשל',
};

const COMMON_TYPES = ['פרוטוקול', 'החלטה', 'פסק דין', 'בקשה', 'תגובה', 'ראיה / מוצג', 'נספח', 'התכתבות', 'אחר'];

/** סוגי מסמכים לפי נתיב (מהאפיון), ואחריהם סוגים משותפים */
export const DOC_TYPES: Record<Track, string[]> = {
  judicial: ['הכרעת דין', 'גזר דין', 'פסק דין', 'החלטה', 'כתב אישום', 'כתב תביעה', 'כתב הגנה'],
  private: ['כתב תביעה', 'כתב הגנה', 'בקשה', 'עתירה', 'חוות דעת', 'הסכם', 'מכתב התראה'],
  prosecution: ['כתב אישום', 'ערר', 'תגובה', 'בקשה למעצר', 'טיעונים לעונש', 'הודעת ערר', 'חוברת נספחים'],
};

export function docTypesFor(track: Track): string[] {
  return [...new Set([...DOC_TYPES[track], ...COMMON_TYPES])];
}

export const ACCEPT =
  '.pdf,.doc,.docx,.rtf,.txt,.png,.jpg,.jpeg,.tif,.tiff,.heic,.webp,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const MAX_BYTES = 100 * 1024 * 1024;

const ALLOWED = /^(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/rtf|text\/plain|image\/(png|jpeg|tiff|heic|webp))$/;

const EXT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  rtf: 'application/rtf',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  webp: 'image/webp',
};

/** סוג הקובץ: מהדפדפן, ואם חסר (נפוץ ב-Windows עבור doc/rtf) לפי הסיומת */
export function contentTypeOf(file: File): string | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const t = ALLOWED.test(file.type) ? file.type : (EXT_TYPES[ext] ?? '');
  return ALLOWED.test(t) ? t : null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function colRef(orgId: string, caseId: string) {
  return collection(firebase().db, 'orgs', orgId, 'cases', caseId, 'documents');
}

export async function listDocuments(orgId: string, caseId: string): Promise<CaseDocument[]> {
  const snap = await getDocs(query(colRef(orgId, caseId), orderBy('uploadedAt', 'desc')));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CaseDocument, 'id'>) }));
}

/**
 * העלאה: קודם הקובץ ל-Storage, ואז רשומת המסמך ב-Firestore (סטטוס uploaded).
 * העיבוד (חילוץ טקסט, OCR, סיווג) מתבצע בשרת ומעדכן את הסטטוס.
 */
/** מעקב חי אחרי מסמכי התיק, כדי שסטטוס העיבוד והסיווג יתעדכנו בלי רענון */
export function watchDocuments(
  orgId: string,
  caseId: string,
  onData: (docs: CaseDocument[]) => void,
  onError: (e: unknown) => void,
) {
  return onSnapshot(
    query(colRef(orgId, caseId), orderBy('uploadedAt', 'desc')),
    (snap) => onData(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CaseDocument, 'id'>) }))),
    onError,
  );
}

export const reprocessDocument = call<{ orgId: string; caseId: string; docId: string }, { status: string }>(
  'reprocessDocument',
);

export interface SearchResult {
  docId: string;
  title: string;
  docType: string | null;
  docDate: string | null;
  count: number;
  snippets: string[];
}

export const searchCase = call<
  { orgId: string; caseId: string; query: string },
  { results: SearchResult[]; total?: number }
>('searchCase');

export interface TimelineEvent {
  id: string;
  date: string;
  description: string;
  sourceDocId?: string;
}

export async function listTimeline(orgId: string, caseId: string): Promise<TimelineEvent[]> {
  const db = firebase().db;
  const snap = await getDocs(query(collection(db, `orgs/${orgId}/cases/${caseId}/timeline`), orderBy('date')));
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<TimelineEvent, 'id'>) }));
}

export async function uploadDocument(
  orgId: string,
  caseId: string,
  uid: string,
  file: File,
  onProgress: (pct: number) => void,
  version?: { versionOf: string; version: number; inherit?: Partial<CaseDocument> },
): Promise<string> {
  const contentType = contentTypeOf(file);
  if (!contentType) throw new Error(`סוג הקובץ ${file.name} אינו נתמך`);
  if (file.size >= MAX_BYTES) throw new Error(`הקובץ ${file.name} גדול מ-100MB`);

  const docRef = doc(colRef(orgId, caseId));
  const safe = file.name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120);
  const storagePath = `orgs/${orgId}/cases/${caseId}/documents/${docRef.id}-${safe}`;
  const task = uploadBytesResumable(ref(firebase().storage, storagePath), file, {
    contentType,
    customMetadata: { docId: docRef.id, uploadedBy: uid },
  });
  await new Promise<void>((resolve, reject) => {
    task.on(
      'state_changed',
      (s) => onProgress(s.totalBytes ? Math.round((s.bytesTransferred / s.totalBytes) * 100) : 0),
      reject,
      () => resolve(),
    );
  });
  await setDoc(docRef, {
    name: file.name.slice(0, 500),
    storagePath,
    contentType,
    size: file.size,
    uploadedBy: uid,
    uploadedAt: serverTimestamp(),
    status: 'uploaded',
    ...(version
      ? {
          versionOf: version.versionOf,
          version: version.version,
          // גרסה חדשה יורשת את הסיווג של הקודמת, עד שהעיבוד או המשתמש יעדכנו
          ...Object.fromEntries(
            (['title', 'docType', 'docDate', 'party', 'topics'] as const)
              .map((k) => [k, version.inherit?.[k]])
              .filter(([, v]) => v !== undefined && v !== ''),
          ),
        }
      : {}),
  });
  return docRef.id;
}

export async function updateClassification(
  orgId: string,
  caseId: string,
  docId: string,
  patch: Pick<CaseDocument, 'title' | 'docType' | 'docDate' | 'party'> & { topics?: string[] },
) {
  await updateDoc(doc(colRef(orgId, caseId), docId), {
    ...patch,
    manualOverride: true,
    updatedAt: serverTimestamp(),
  });
}

export async function deleteDocument(orgId: string, caseId: string, d: CaseDocument) {
  await deleteObject(ref(firebase().storage, d.storagePath)).catch((e: { code?: string }) => {
    if (e.code !== 'storage/object-not-found') throw e;
  });
  await deleteDoc(doc(colRef(orgId, caseId), d.id));
}

/** הורדה דרך ה-SDK (עם בדיקת הרשאות), בלי ליצור קישור ציבורי עם טוקן */
export async function downloadDocument(d: CaseDocument) {
  const { orgId, caseId } = caseOfPath(d.storagePath);
  await recordAccess(orgId, caseId, 'document.downloaded', d.id);
  const blob = await getBlob(ref(firebase().storage, d.storagePath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = d.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** קיבוץ לפי שרשרת גרסאות: לכל מסמך מקורי, הגרסה האחרונה והגרסאות הקודמות */
export function groupVersions(docs: CaseDocument[]) {
  const groups = new Map<string, CaseDocument[]>();
  for (const d of docs) {
    const root = d.versionOf ?? d.id;
    groups.set(root, [...(groups.get(root) ?? []), d]);
  }
  return [...groups.entries()].map(([root, list]) => {
    const sorted = [...list].sort((a, b) => (b.version ?? 1) - (a.version ?? 1));
    return { root, latest: sorted[0], older: sorted.slice(1) };
  });
}

export interface SemanticHit {
  caseId: string;
  caseTitle: string;
  docId: string;
  docTitle: string;
  page?: number;
  snippet: string;
  score: number;
}

/** חיפוש לפי משמעות: בתיק אחד (caseId) או בכל התיקים שלי בארגון */
export const semanticSearch = call<
  { orgId: string; caseId?: string; query: string },
  { results: SemanticHit[]; truncated: boolean; unindexed: number }
>('semanticSearch');

export const indexCase = call<{ orgId: string; caseId: string }, { indexed: number; remaining: number }>('indexCase', {
  timeout: 540_000,
});
