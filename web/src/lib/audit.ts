'use client';

import { collection, getDocs, limit, orderBy, query, startAfter, where, type QueryDocumentSnapshot, type Timestamp } from 'firebase/firestore';
import { call, firebase } from './firebase';

export type AccessAction = 'case.viewed' | 'document.downloaded' | 'draft.viewed' | 'draft.downloaded' | 'edit.downloaded' | 'booklet.downloaded' | 'protocol.viewed';

const recordAccessFn = call<{ orgId: string; caseId: string; action: AccessAction; targetId?: string }, { ok: true }>('recordAccess');

/** רישום ביומן. הורדה לא מתבצעת אם הרישום נכשל. */
export function recordAccess(orgId: string, caseId: string, action: AccessAction, targetId?: string) {
  return recordAccessFn({ orgId, caseId, action, ...(targetId ? { targetId } : {}) });
}

/** מזהי הארגון והתיק מתוך נתיב קובץ בתיק (orgs/{o}/cases/{c}/...) */
export function caseOfPath(path: string): { orgId: string; caseId: string } {
  const m = /^orgs\/([^/]+)\/cases\/([^/]+)\//.exec(path);
  if (!m) throw new Error('נתיב קובץ לא תקין');
  return { orgId: m[1], caseId: m[2] };
}

export interface AuditEntry {
  id: string;
  action: string;
  actorUid: string;
  targetUid?: string;
  targetEmail?: string;
  caseId?: string;
  details?: Record<string, unknown>;
  at?: Timestamp;
}

export const AUDIT_LABELS: Record<string, string> = {
  'org.created': 'יצירת ארגון',
  'org.updated': 'עדכון ארגון',
  'guest.claimed': 'העברת מסמכים מהבוט לחשבון',
  'member.invited': 'הזמנת משתמש',
  'member.joined': 'הצטרפות לארגון',
  'member.roleChanged': 'שינוי תפקיד',
  'member.suspended': 'השעיית משתמש',
  'member.reactivated': 'החזרת משתמש',
  'invite.revoked': 'ביטול הזמנה',
  'case.created': 'פתיחת תיק',
  'case.shared': 'שיתוף תיק',
  'case.unshared': 'הסרת שיתוף',
  'library.contributed': 'תרומה לספרייה הכללית',
  'case.viewed': 'צפייה בתיק',
  'case.searched': 'חיפוש בתיק',
  'document.uploaded': 'העלאת מסמך',
  'document.copied': 'הוספת מסמכים מתיק אחר',
  'document.downloaded': 'הורדת מסמך',
  'draft.requested': 'בקשת טיוטה',
  'draft.viewed': 'צפייה בטיוטה',
  'draft.downloaded': 'הורדת טיוטה',
  'edit.requested': 'בקשת עריכה',
  'edit.downloaded': 'הורדת עריכה',
  'template.updated': 'עדכון תבנית מסמכים',
  'booklet.created': 'הפקת חוברת נספחים',
  'booklet.downloaded': 'הורדת חוברת נספחים',
  'protocol.viewed': 'צפייה בפרוטוקול',
  'case.messaging': 'אישור עבודה בטלגרם',
  'channel.linked': 'חיבור טלגרם',
  'channel.unlinked': 'ניתוק טלגרם',
  'channel.termsAccepted': 'אישור תנאי השימוש בטלגרם',
  'draft.sent': 'שליחת טיוטה בטלגרם',
  'case.side': 'שינוי הצד שמייצגים בתיק',
  'case.asked': 'שאלה על התיק בטלגרם',
  'edit.sent': 'שליחת עריכה בטלגרם',
  'draft.failed': 'טיוטה שנכשלה',
  'edit.failed': 'עריכה שנכשלה',
};

export const AUDIT_GROUPS: Record<string, string[]> = {
  'הרשאות ומשתמשים': ['org.created', 'org.updated', 'guest.claimed', 'member.invited', 'member.joined', 'member.roleChanged', 'member.suspended', 'member.reactivated', 'invite.revoked', 'case.shared', 'case.unshared', 'case.messaging', 'channel.linked', 'channel.unlinked', 'channel.termsAccepted'],
  'צפייה והורדה': ['case.viewed', 'case.searched', 'case.asked', 'document.downloaded', 'draft.viewed', 'draft.downloaded', 'edit.downloaded', 'booklet.downloaded', 'protocol.viewed', 'draft.sent', 'edit.sent'],
  'יצירה': ['case.created', 'document.uploaded', 'document.copied', 'draft.requested', 'edit.requested', 'booklet.created', 'library.contributed'],
};

const PAGE = 100;

export async function loadAudit(
  orgId: string,
  filter: { actions?: string[]; caseId?: string },
  after?: QueryDocumentSnapshot,
): Promise<{ entries: AuditEntry[]; last?: QueryDocumentSnapshot }> {
  const parts = [
    ...(filter.actions?.length ? [where('action', 'in', filter.actions.slice(0, 30))] : []),
    ...(filter.caseId ? [where('caseId', '==', filter.caseId)] : []),
    orderBy('at', 'desc'),
    ...(after ? [startAfter(after)] : []),
    limit(PAGE),
  ];
  const s = await getDocs(query(collection(firebase().db, 'orgs', orgId, 'audit'), ...parts));
  return {
    entries: s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<AuditEntry, 'id'>) })),
    last: s.docs.length === PAGE ? s.docs[s.docs.length - 1] : undefined,
  };
}
