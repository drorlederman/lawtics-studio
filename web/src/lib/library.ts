'use client';

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import { getBlob, ref, uploadBytesResumable } from 'firebase/storage';
import { MAX_BYTES, contentTypeOf, type DocStatus } from './documents';
import { call, firebase } from './firebase';
import type { Track } from './types';

/** ספרייה אישית או ספריית הארגון */
export type Scope = { kind: 'personal'; uid: string } | { kind: 'org'; orgId: string };

export interface Example {
  id: string;
  name: string;
  storagePath: string;
  contentType: string;
  size: number;
  track: Track;
  status: DocStatus;
  authorUid?: string;
  createdAt?: Timestamp;
  title?: string;
  docType?: string;
  field?: string;
  topics?: string[];
  summary?: string;
}

export interface GlobalExample {
  id: string;
  title: string;
  track: Track;
  docType: string;
  field?: string;
  topics?: string[];
  chars?: number;
}

export type SubmissionStatus = 'awaiting-user' | 'pending-review' | 'approved' | 'rejected';

export interface Submission {
  id: string;
  submitterUid: string;
  title: string;
  track: Track;
  docType: string;
  field?: string;
  topics?: string[];
  redactedText: string;
  redactions?: number;
  status: SubmissionStatus;
  reviewNote?: string | null;
  createdAt?: Timestamp;
}

export const SUBMISSION_LABELS: Record<SubmissionStatus, string> = {
  'awaiting-user': 'ממתינה לבדיקה שלך',
  'pending-review': 'ממתינה לאישור מנהל מערכת',
  approved: 'פורסמה',
  rejected: 'נדחתה',
};

function colPath(scope: Scope) {
  return scope.kind === 'personal' ? `users/${scope.uid}/examples` : `orgs/${scope.orgId}/library`;
}

export function watchExamples(scope: Scope, onData: (e: Example[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    query(collection(firebase().db, colPath(scope)), orderBy('createdAt', 'desc')),
    (s) => onData(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Example, 'id'>) }))),
    onError,
  );
}

export async function uploadExample(
  scope: Scope,
  uid: string,
  file: File,
  track: Track,
  onProgress: (pct: number) => void,
): Promise<void> {
  const contentType = contentTypeOf(file);
  if (!contentType) throw new Error(`סוג הקובץ ${file.name} אינו נתמך`);
  if (file.size >= MAX_BYTES) throw new Error(`הקובץ ${file.name} גדול מ-100MB`);
  const docRef = doc(collection(firebase().db, colPath(scope)));
  const safe = file.name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120);
  // בספריית הארגון כל מעלה כותב לתיקייה שלו (נאכף בכללים)
  const storagePath = scope.kind === 'org' ? `${colPath(scope)}/${uid}/${docRef.id}-${safe}` : `${colPath(scope)}/${docRef.id}-${safe}`;
  const task = uploadBytesResumable(ref(firebase().storage, storagePath), file, { contentType });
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
    track,
    status: 'uploaded',
    createdAt: serverTimestamp(),
    ...(scope.kind === 'org' ? { authorUid: uid } : {}),
  });
}

export async function updateExample(
  scope: Scope,
  id: string,
  patch: Partial<Pick<Example, 'title' | 'docType' | 'topics' | 'track'>>,
) {
  await updateDoc(doc(firebase().db, colPath(scope), id), { ...patch, manualOverride: true, updatedAt: serverTimestamp() });
}

export async function deleteExample(scope: Scope, id: string) {
  await deleteDoc(doc(firebase().db, colPath(scope), id));
}

export async function downloadExample(e: Example) {
  const blob = await getBlob(ref(firebase().storage, e.storagePath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = e.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function listGlobal(): Promise<GlobalExample[]> {
  const s = await getDocs(query(collection(firebase().db, 'globalLibrary'), orderBy('publishedAt', 'desc')));
  return s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<GlobalExample, 'id'>) }));
}

export async function globalText(id: string): Promise<string> {
  const s = await getDoc(doc(firebase().db, 'globalLibrary', id, 'content', 'text'));
  return (s.get('text') as string) ?? '';
}

export function watchSubmissions(
  filter: { submitterUid: string } | { pending: true },
  onData: (s: Submission[]) => void,
  onError: (e: unknown) => void,
) {
  const col = collection(firebase().db, 'globalSubmissions');
  const q = 'pending' in filter ? query(col, where('status', '==', 'pending-review')) : query(col, where('submitterUid', '==', filter.submitterUid));
  return onSnapshot(
    q,
    (s) =>
      onData(
        s.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<Submission, 'id'>) }))
          .sort((a, b) => (b.createdAt?.toMillis() ?? 0) - (a.createdAt?.toMillis() ?? 0)),
      ),
    onError,
  );
}

export const proposeGlobalExample = call<
  { kind: 'personal' | 'org'; orgId?: string | null; exampleId: string },
  { id: string; redactions: number }
>('proposeGlobalExample');
export const confirmGlobalSubmission = call<{ id: string; title: string; text: string }, { ok: boolean }>(
  'confirmGlobalSubmission',
);
export const withdrawGlobalSubmission = call<{ id: string }, { ok: boolean }>('withdrawGlobalSubmission');
export const reviewGlobalSubmission = call<
  { id: string; approve: boolean; note?: string | null },
  { status: string; globalId?: string }
>('reviewGlobalSubmission');
