'use client';

import { collection, deleteDoc, deleteField, doc, onSnapshot, orderBy, query, serverTimestamp, setDoc, updateDoc, type Timestamp } from 'firebase/firestore';
import { getBlob, ref } from 'firebase/storage';
import { call, firebase } from './firebase';
import { caseOfPath, recordAccess } from './audit';

export interface DraftParty {
  label: string;
  name: string;
  details: string[];
}

export interface DraftBody {
  caption: { court: string; caseNumber: string; extraLines: string[]; sideA: DraftParty[]; sideB: DraftParty[] };
  title: string;
  intro: string[];
  sections: { heading: string; paragraphs: string[] }[];
  signature: { name: string; title: string; role: string };
  citations: { citation: string; kind: 'law' | 'case' | 'other' }[];
  openIssues: string[];
}

export type DraftStatus = 'queued' | 'processing' | 'ready' | 'failed';

export interface DraftDoc {
  id: string;
  createdBy: string;
  docType: string;
  instructions: string;
  sourceDocIds: string[];
  status: DraftStatus;
  /** השלב בתוך processing, אחרי שהטיוטה נכתבה */
  stage?: 'review-queued' | 'review';
  /** חסר בטיוטות שנכתבו לפני שהיה סבב ביקורת */
  review?: { done: boolean; changes: string[] };
  draft?: DraftBody;
  docxPath?: string;
  processingError?: string;
  processingErrorDetail?: string;
  createdAt?: Timestamp;
}

export const DRAFT_STATUS: Record<DraftStatus, string> = {
  queued: 'בתור',
  processing: 'בניסוח…',
  ready: 'מוכנה',
  failed: 'נכשלה',
};

export const DRAFT_ERRORS: Record<string, string> = {
  refused: 'המודל סירב לנסח את הבקשה. נסו לנסח את ההנחיות אחרת.',
  'too-long': 'הטיוטה ארוכה מדי לבקשה אחת. נסו לצמצם את ההיקף.',
  failed: 'הניסוח נכשל. נסו שוב.',
  'wrong-side': 'הטיוטה יצאה לטובת הצד הלא נכון, ולכן לא נשמרה. נסו שוב, וכתבו במפורש מטעם מי ועל איזה מסמך עונים.',
  budget: 'הגעתם לתקרת העלות החודשית שהוגדרה. מנהל המערכת יכול להגדיל אותה במסך "שימוש ועלויות".',
  'sources-unread': 'לא הצלחנו לקרוא את המסמכים שנבחרו. כדאי להעלות אותם שוב, או לבחור מסמכים אחרים.',
  'model-quota': 'הגעתם למכסת השימוש במודל ב-Google Cloud (Vertex AI). יש לבקש הגדלת מכסה, ואז לנסות שוב.',
};

export type ExampleRef = { kind: 'personal' | 'org' | 'global'; id: string };

export const requestDraft = call<
  { orgId: string; caseId: string; sourceDocIds: string[]; targetDocId?: string; examples: ExampleRef[]; instructions: string; useStyle: boolean },
  { draftId: string }
>('requestDraft');

/** זיהוי סוג המסמך מתוך תיאור הבקשה (בזמן הקלדה) */
export const suggestDocType = call<
  { orgId: string; caseId: string; text: string },
  { docType: string; category: string; confident: boolean }
>('suggestDocType');

const draftsCol = (orgId: string, caseId: string) => collection(firebase().db, 'orgs', orgId, 'cases', caseId, 'drafts');

export function watchDrafts(orgId: string, caseId: string, onData: (d: DraftDoc[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    query(draftsCol(orgId, caseId), orderBy('createdAt', 'desc')),
    (s) => onData(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<DraftDoc, 'id'>) }))),
    onError,
  );
}

export async function deleteDraft(orgId: string, caseId: string, id: string) {
  await deleteDoc(doc(draftsCol(orgId, caseId), id));
}

export async function downloadDraft(d: DraftDoc) {
  if (!d.docxPath) return;
  const { orgId, caseId } = caseOfPath(d.docxPath);
  await recordAccess(orgId, caseId, 'draft.downloaded', d.id);
  const blob = await getBlob(ref(firebase().storage, d.docxPath));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(d.draft?.title || d.docType).replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)}.docx`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------- פסיקה בתיק ----------

export interface CaseLaw {
  id: string;
  citation: string;
  kind: 'law' | 'case' | 'other';
  source: 'draft' | 'manual';
  createdBy?: string;
  draftIds?: string[];
  verified?: boolean;
  verifiedBy?: string;
  docId?: string;
  note?: string;
}

const lawCol = (orgId: string, caseId: string) => collection(firebase().db, 'orgs', orgId, 'cases', caseId, 'caselaw');

export function watchCaseLaw(orgId: string, caseId: string, onData: (d: CaseLaw[]) => void, onError: (e: unknown) => void) {
  return onSnapshot(
    lawCol(orgId, caseId),
    (s) =>
      onData(
        s.docs
          .map((d) => ({ id: d.id, ...(d.data() as Omit<CaseLaw, 'id'>) }))
          .sort((a, b) => a.kind.localeCompare(b.kind) || a.citation.localeCompare(b.citation, 'he')),
      ),
    onError,
  );
}

export async function addCaseLaw(orgId: string, caseId: string, uid: string, citation: string, kind: CaseLaw['kind']) {
  await setDoc(doc(lawCol(orgId, caseId)), { citation: citation.trim().slice(0, 500), kind, source: 'manual', createdBy: uid, createdAt: serverTimestamp() });
}

export async function setVerified(orgId: string, caseId: string, id: string, uid: string, verified: boolean) {
  await updateDoc(
    doc(lawCol(orgId, caseId), id),
    verified
      ? { verified: true, verifiedBy: uid, verifiedAt: serverTimestamp(), updatedAt: serverTimestamp() }
      : { verified: false, verifiedBy: deleteField(), verifiedAt: deleteField(), updatedAt: serverTimestamp() },
  );
}

export async function updateCaseLaw(orgId: string, caseId: string, id: string, patch: Partial<Pick<CaseLaw, 'docId' | 'note'>>) {
  await updateDoc(doc(lawCol(orgId, caseId), id), { ...patch, updatedAt: serverTimestamp() });
}

export async function deleteCaseLaw(orgId: string, caseId: string, id: string) {
  await deleteDoc(doc(lawCol(orgId, caseId), id));
}
