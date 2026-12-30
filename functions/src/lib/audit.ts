import type { Transaction } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { db, FieldValue } from './firebase';
import { failureKind } from './generate';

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
  | 'case.asked'
  | 'case.side'
  | 'document.uploaded'
  | 'document.copied'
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
  | 'edit.sent'
  | 'draft.failed'
  | 'edit.failed';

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

/** כישלון של טיוטה או עריכה, עם סיבה טכנית בלבד, כדי שמנהל המערכת יראה מה קרה בלי לראות תוכן */
export async function reportFailure(kind: 'draft' | 'edit', f: { orgId: string; caseId: string; uid: string; id: string; code: string; err: unknown }): Promise<void> {
  const why = failureKind(f.err);
  await writeAudit(f.orgId, {
    action: `${kind}.failed`,
    actorUid: f.uid,
    caseId: f.caseId,
    details: { targetId: f.id, reason: why === 'internal' ? f.code : `${f.code}, ${why}` },
  }).catch((e) => logger.error('failure report failed', { err: String(e).slice(0, 300) }));
}
