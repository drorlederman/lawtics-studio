'use client';

import { collection, deleteDoc, doc, onSnapshot, orderBy, query, type Timestamp } from 'firebase/firestore';
import { getBlob, ref } from 'firebase/storage';
import { call, firebase } from './firebase';
import { caseOfPath, recordAccess } from './audit';

export type EditSource = { kind: 'document' | 'draft' | 'edit'; id: string };
export type EditStatus = 'queued' | 'processing' | 'ready' | 'failed';

export interface EditChange {
  paragraph: number;
  find: string;
  replace: string;
  reason: string;
  applied: boolean;
}

export interface EditDoc {
  id: string;
  createdBy: string;
  source: EditSource;
  sourceName: string;
  instructions: string;
  mode: 'track' | 'direct';
  withComments: boolean;
  applyComments?: boolean;
  author: string;
  status: EditStatus;
  summary?: string;
  changes?: EditChange[];
  applied?: number;
  failedCount?: number;
  comments?: number;
  handledComments?: number;
  outputPath?: string;
  processingError?: string;
  processingErrorDetail?: string;
  createdAt?: Timestamp;
}

export const EDIT_STATUS: Record<EditStatus, string> = {
  queued: 'בתור',
  processing: 'בעריכה…',
  ready: 'מוכנה',
  failed: 'נכשלה',
};

export const EDIT_ERRORS: Record<string, string> = {
  budget: 'הגעתם לתקרת העלות החודשית שהוגדרה. מנהל המערכת יכול להגדיל אותה במסך "שימוש ועלויות".',
  'model-quota': 'הגעתם למכסת השימוש במודל ב-Google Cloud (Vertex AI). יש לבקש הגדלת מכסה, ואז לנסות שוב.',
  refused: 'המודל סירב לערוך את המסמך. נסו לנסח את ההנחיות אחרת.',
  'too-long': 'רשימת השינויים ארוכה מדי לבקשה אחת. נסו לצמצם את ההיקף.',
  'too-large': 'הקובץ גדול מדי לעריכה (עד 20MB).',
  'not-docx': 'הקובץ אינו מסמך Word תקין.',
  'no-comments': 'לא נמצאו בקובץ הערות פתוחות לביצוע. כתבו מה לשנות ונסו שוב.',
  failed: 'העריכה נכשלה. נסו שוב.',
};

export const requestEdit = call<
  { orgId: string; caseId: string; source: EditSource; instructions: string; mode: 'track' | 'direct'; withComments: boolean; applyComments: boolean; author: string },
  { editId: string }
>('requestEdit');

const editsCol = (orgId: string, caseId: string) => collection(firebase().db, 'orgs', orgId, 'cases', caseId, 'edits');

export function watchEdits(orgId: string, caseId: string, onData: (d: EditDoc[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    query(editsCol(orgId, caseId), orderBy('createdAt', 'desc')),
    (s) => onData(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<EditDoc, 'id'>) }))),
    onError,
  );
}

export async function deleteEdit(orgId: string, caseId: string, id: string) {
  await deleteDoc(doc(editsCol(orgId, caseId), id));
}

export async function downloadEdit(e: EditDoc) {
  if (!e.outputPath) return;
  const { orgId, caseId } = caseOfPath(e.outputPath);
  await recordAccess(orgId, caseId, 'edit.downloaded', e.id);
  const blob = await getBlob(ref(firebase().storage, e.outputPath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const base = e.sourceName.replace(/\.docx$/i, '').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 70);
  a.download = `${base} - ${e.mode === 'track' ? 'עם סימון שינויים' : 'ערוך'}.docx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
