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
  monthlyBudgetUsd: number | null;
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
  { orgId: string; name?: string; tracks?: Track[]; status?: OrgStatus; monthlyBudgetUsd?: number | null },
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

// ---------- שימוש ועלויות ----------

export interface UsageSummary {
  costUsd: number;
  calls: number;
  ocrPages: number;
  byModel: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; calls?: number; costUsd?: number }>;
  byFeature: Record<string, { calls?: number; costUsd?: number }>;
}
export interface Limits {
  globalMonthlyUsd: number | null;
  defaultOrgMonthlyUsd: number | null;
  defaultUserMonthlyUsd: number | null;
}
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface Pricing {
  models: Record<string, ModelPrice>;
  ocrPer1000Pages: number;
}
export interface UsageReport {
  month: string;
  total: UsageSummary;
  orgs: (UsageSummary & { orgId: string; name: string; monthlyBudgetUsd: number | null; effectiveBudgetUsd: number | null })[];
  users: { uid: string; email: string; orgId: string | null; costUsd: number; calls: number; ocrPages: number }[];
  days: { day: string; costUsd: number; calls: number }[];
  limits: Limits;
  pricing: Pricing;
  provider: LlmProvider;
}

export type LlmProvider = 'vertex' | 'anthropic';

export const FEATURE_LABELS: Record<string, string> = {
  documents: 'עיבוד מסמכים (סריקה וסיווג)',
  draft: 'ניסוח טיוטות',
  detect: 'זיהוי סוג מסמך',
  edit: 'עריכה וסימון שינויים',
  style: 'פרופיל סגנון',
  library: 'ספריות דוגמאות',
};

export const adminUsage = call<{ month?: string }, UsageReport>('adminUsage');
export const adminSetLimits = call<Limits, { ok: true }>('adminSetLimits');
export const adminSetPricing = call<Pricing, { ok: true }>('adminSetPricing');
export const adminSetProvider = call<{ provider: LlmProvider }, { ok: true; provider: LlmProvider }>('adminSetProvider');

export const fmtUsd = (n: number) =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n > 0 && n < 1 ? 4 : 2 })}`;
export const fmtNum = (n: number) => n.toLocaleString('he-IL');
