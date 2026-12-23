import type { Transaction } from 'firebase-admin/firestore';
import { db, FieldValue } from './firebase';

export type AuditAction =
  | 'org.created'
  | 'org.updated'
  | 'member.invited'
  | 'member.joined'
  | 'member.roleChanged'
  | 'member.suspended'
  | 'member.reactivated'
  | 'invite.revoked'
  | 'case.created'
  | 'case.shared'
  | 'case.unshared'
  | 'library.contributed'
  | 'case.viewed'
  | 'case.searched'
  | 'document.uploaded'
  | 'document.downloaded'
  | 'draft.requested'
  | 'draft.viewed'
  | 'draft.downloaded'
  | 'edit.requested'
  | 'edit.downloaded'
  | 'template.updated'
  | 'booklet.created'
  | 'booklet.downloaded'
  | 'protocol.viewed'
  | 'case.messaging'
  | 'channel.linked'
  | 'channel.unlinked'
  | 'channel.termsAccepted'
  | 'guest.claimed'
  | 'draft.sent'
  | 'edit.sent';

export interface AuditEvent {
  action: AuditAction;
  actorUid: string;
  targetUid?: string;
  targetEmail?: string;
  caseId?: string;
  details?: Record<string, unknown>;
}

/** רשומת יומן בתוך batch, יחד עם השינוי שהיא מתעדת */
export function auditInBatch(batch: FirebaseFirestore.WriteBatch, orgId: string, event: AuditEvent): void {
  batch.set(db.collection(`orgs/${orgId}/audit`).doc(), { ...event, at: FieldValue.serverTimestamp() });
}

/** יומן פעולות: נכתב רק מהשרת (הכללים חוסמים כתיבה מהלקוח). */
export function writeAudit(orgId: string, event: AuditEvent, tx: Transaction): void;
export function writeAudit(orgId: string, event: AuditEvent): Promise<unknown>;
export function writeAudit(orgId: string, event: AuditEvent, tx?: Transaction): Promise<unknown> | void {
  const ref = db.collection(`orgs/${orgId}/audit`).doc();
  const data = { ...event, at: FieldValue.serverTimestamp() };
  if (tx) {
    tx.set(ref, data);
    return;
  }
  return ref.set(data);
}
