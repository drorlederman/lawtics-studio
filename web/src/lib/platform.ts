import { call } from './firebase';
import type { OrgRole, Track } from './types';

/** קריאות לניהול המערכת. השרת בודק שהמשתמש מנהל מערכת. */

export type UsageAction = 'document.uploaded' | 'draft.requested' | 'edit.requested';
export type OrgStatus = 'active' | 'suspended';

export interface OrgRow {
  id: string;
  name: string;
  tracks: Track[];
  status: OrgStatus;
  createdAt: number | null;
  members: number;
  cases: number;
  usage: Record<UsageAction, number>;
}

export interface OrgDetail extends Omit<OrgRow, 'members'> {
  members: { uid: string; email: string; displayName: string | null; role: OrgRole; status: 'active' | 'suspended' }[];
  invites: { id: string; email: string; role: OrgRole; expiresAt: number | null }[];
}

export interface PlatformUser {
  uid: string;
  email: string;
  displayName: string | null;
  disabled: boolean;
  emailVerified: boolean;
  mfaFactors: { factorId: string; enrolled: string | null }[];
  platformAdmin: boolean;
  createdAt: string | null;
  lastSignIn: string | null;
  memberships: { orgId: string; orgName: string; role: OrgRole; status: string }[];
}

export const USAGE_LABELS: Record<UsageAction, string> = {
  'document.uploaded': 'מסמכים שהועלו',
  'draft.requested': 'טיוטות',
  'edit.requested': 'עריכות',
};

export const adminListOrgs = call<Record<string, never>, { orgs: OrgRow[]; usageDays: number }>('adminListOrgs');
export const adminGetOrg = call<{ orgId: string }, OrgDetail>('adminGetOrg');
export const adminUpdateOrg = call<
  { orgId: string; name?: string; tracks?: Track[]; status?: OrgStatus },
  { ok: true }
>('adminUpdateOrg');
export const adminSetMemberRole = call<{ orgId: string; uid: string; role: OrgRole }, { ok: true }>(
  'adminSetMemberRole',
);
export const adminFindUser = call<{ email: string }, { user: PlatformUser | null }>('adminFindUser');
export const adminUpdateUser = call<
  { uid: string; disabled?: boolean; resetMfa?: true; platformAdmin?: boolean },
  { ok: true }
>('adminUpdateUser');

export const fmtDate = (ms: number | string | null) => (ms ? new Date(ms).toLocaleDateString('he-IL') : '—');
