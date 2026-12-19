'use client';

import { collectionGroup, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { firebase } from './firebase';
import type { CaseDoc, CaseRole } from './types';

/** התיקים ששותפו עם המשתמש בארגון הנוכחי */
export async function listMyCases(orgId: string, uid: string): Promise<CaseDoc[]> {
  const { db } = firebase();
  const access = await getDocs(
    query(collectionGroup(db, 'access'), where('uid', '==', uid), where('orgId', '==', orgId)),
  );
  const cases = await Promise.all(
    access.docs.map(async (a) => {
      const caseRef = a.ref.parent.parent;
      if (!caseRef) return null;
      try {
        const snap = await getDoc(caseRef);
        if (!snap.exists()) return null;
        return { id: snap.id, orgId, ...snap.data(), myRole: a.get('role') as CaseRole } as CaseDoc;
      } catch {
        return null;
      }
    }),
  );
  return cases.filter((c): c is CaseDoc => c !== null);
}

export async function getCase(orgId: string, caseId: string, uid: string): Promise<CaseDoc | null> {
  const { db } = firebase();
  const [snap, access] = await Promise.all([
    getDoc(doc(db, 'orgs', orgId, 'cases', caseId)),
    getDoc(doc(db, 'orgs', orgId, 'cases', caseId, 'access', uid)),
  ]);
  if (!snap.exists()) return null;
  return { id: snap.id, orgId, ...snap.data(), myRole: access.get('role') as CaseRole } as CaseDoc;
}
