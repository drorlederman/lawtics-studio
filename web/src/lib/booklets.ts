'use client';

import { collection, deleteDoc, doc, onSnapshot, orderBy, query, type Timestamp } from 'firebase/firestore';
import { getBlob, ref } from 'firebase/storage';
import { call, firebase } from './firebase';
import { recordAccess } from './audit';

export type AnnexNumbering = 'decimal' | 'hebrew';

export interface BookletItem {
  docId: string;
  label: string;
  title: string;
  startPage: number;
  pageCount: number;
  fromText?: boolean;
}

export interface Booklet {
  id: string;
  title: string;
  numbering: AnnexNumbering;
  items: BookletItem[];
  pageCount: number;
  sizeBytes: number;
  storagePath: string;
  createdBy: string;
  createdAt?: Timestamp;
}

export const MAX_ANNEXES = 80;

/** הפקה רצה בשרת ויכולה לקחת יותר מדקה בחוברות גדולות */
export const buildAnnexBooklet = call<
  { orgId: string; caseId: string; title: string; numbering: AnnexNumbering; startNumber: number; items: { docId: string; title: string }[] },
  { bookletId: string; pageCount: number; fromText: string[] }
>('buildAnnexBooklet', { timeout: 310_000 });

export function watchBooklets(orgId: string, caseId: string, onData: (b: Booklet[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    query(collection(firebase().db, 'orgs', orgId, 'cases', caseId, 'booklets'), orderBy('createdAt', 'desc')),
    (snap) => onData(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Booklet, 'id'>) }))),
    onError,
  );
}

export async function deleteBooklet(orgId: string, caseId: string, id: string) {
  await deleteDoc(doc(firebase().db, 'orgs', orgId, 'cases', caseId, 'booklets', id));
}

export async function downloadBooklet(orgId: string, caseId: string, b: Booklet) {
  await recordAccess(orgId, caseId, 'booklet.downloaded', b.id);
  const blob = await getBlob(ref(firebase().storage, b.storagePath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${b.title.replace(/[\\/:*?"<>|]/g, ' ').trim() || 'חוברת נספחים'}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
