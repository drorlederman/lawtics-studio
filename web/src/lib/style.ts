'use client';

import { collection, deleteDoc, doc, onSnapshot, orderBy, query, serverTimestamp, setDoc, type Timestamp } from 'firebase/firestore';
import { ref, uploadBytesResumable } from 'firebase/storage';
import { MAX_BYTES, contentTypeOf, type DocStatus } from './documents';
import { call, firebase } from './firebase';

export interface StyleSample {
  id: string;
  name: string;
  size: number;
  status: DocStatus;
  chars?: number;
  createdAt?: Timestamp;
}

export interface StyleProfile {
  summary: string;
  structure: string;
  sentences: string;
  citations: string;
  tone: string;
  phrases: string[];
  avoid: string[];
  excerpts: string[];
  sampleCount: number;
  updatedAt?: Timestamp;
}

const col = (uid: string) => collection(firebase().db, 'users', uid, 'styleSamples');

export function watchSamples(uid: string, onData: (s: StyleSample[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    query(col(uid), orderBy('createdAt', 'desc')),
    (s) => onData(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StyleSample, 'id'>) }))),
    onError,
  );
}

export function watchProfile(uid: string, onData: (p: StyleProfile | null) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    doc(firebase().db, 'users', uid, 'styleProfile', 'current'),
    (s) => onData(s.exists() ? (s.data() as StyleProfile) : null),
    onError,
  );
}

export async function uploadSample(uid: string, file: File, onProgress: (pct: number) => void) {
  const contentType = contentTypeOf(file);
  if (!contentType) throw new Error(`סוג הקובץ ${file.name} אינו נתמך`);
  if (file.size >= MAX_BYTES) throw new Error(`הקובץ ${file.name} גדול מ-100MB`);
  const docRef = doc(col(uid));
  const safe = file.name.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120);
  const storagePath = `users/${uid}/styleSamples/${docRef.id}-${safe}`;
  const task = uploadBytesResumable(ref(firebase().storage, storagePath), file, { contentType });
  await new Promise<void>((resolve, reject) => {
    task.on('state_changed', (s) => onProgress(s.totalBytes ? Math.round((s.bytesTransferred / s.totalBytes) * 100) : 0), reject, () => resolve());
  });
  await setDoc(docRef, { name: file.name.slice(0, 500), storagePath, contentType, size: file.size, status: 'uploaded', createdAt: serverTimestamp() });
}

export async function deleteSample(uid: string, id: string) {
  await deleteDoc(doc(col(uid), id));
}

export const buildStyleProfile = call<Record<string, never>, { sampleCount: number }>('buildStyleProfile');
