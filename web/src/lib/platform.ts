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
  question: 'שאלות על התיק',
};

export const adminUsage = call<{ month?: string }, UsageReport>('adminUsage');
export const adminSetLimits = call<Limits, { ok: true }>('adminSetLimits');
export const adminSetPricing = call<Pricing, { ok: true }>('adminSetPricing');
export const adminSetProvider = call<{ provider: LlmProvider }, { ok: true; provider: LlmProvider }>('adminSetProvider');

export const fmtUsd = (n: number) =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n > 0 && n < 1 ? 4 : 2 })}`;
export const fmtNum = (n: number) => n.toLocaleString('he-IL');

// ---------- פעילות ומכסות לכל משתמש (מספרים בלבד, בלי תוכן ובלי שמות קבצים) ----------

export type Unit = 'drafts' | 'edits' | 'documents';
export const UNIT_LABELS: Record<Unit, string> = { drafts: 'מסמכים שנוסחו', edits: 'סבבי תיקונים', documents: 'קבצים שהועלו' };
export interface TrialSettings extends Record<Unit, number> {
  enabled: boolean;
  userUsd: number;
  paidUserUsd: number;
  dailyUsd: number;
}
export interface UserLimits extends Record<Unit, number | null> {
  monthlyUsd: number | null;
  blocked: boolean;
}
export interface TrafficUser {
  uid: string;
  guest: boolean;
  trial: boolean;
  email: string | null;
  channel: string | null;
  joinedAt: number | null;
  lastAt: number | null;
  disabled: boolean;
  messages: number;
  total: Record<Unit, number>;
  used: Record<Unit, number>;
  costUsd: number;
  ocrPages: number;
  limits: UserLimits;
  granted: Record<Unit, number>;
  paid: boolean;
  subscription: string | null;
}
export interface PaymentReview {
  id: string;
  uid: string;
  amountIls: number;
  reasons: ('amount' | 'reused' | 'canceled' | 'double' | 'not-eligible')[];
  at: number | null;
}
export interface TrafficDetail {
  events: { action: string; at: number | null; reason?: string }[];
  files: { type: string; size: number; pages: number | null; status: string; at: number | null }[];
}

export const adminTraffic = call<Record<string, never>, { month: string; trial: TrialSettings; trialTodayUsd: number; users: TrafficUser[]; truncated: boolean; mailReady: boolean; review: PaymentReview[] }>('adminTraffic');
export const adminUserTraffic = call<{ uid: string }, TrafficDetail>('adminUserTraffic');
export const adminSetUserLimits = call<UserLimits & { uid: string }, { ok: true }>('adminSetUserLimits');
export const adminEndTrial = call<{ uid: string }, { ok: true }>('adminEndTrial');
export const adminSetTrial = call<TrialSettings, { ok: true }>('adminSetTrial');

export const userLabel = (u: Pick<TrafficUser, 'uid' | 'email' | 'guest'>) => (u.guest ? `אנונימי ${u.uid.slice(6, 12)}` : (u.email ?? u.uid));
/** המכסה שחלה בפועל. null = בלי הגבלה */
export const limitFor = (u: Pick<TrafficUser, 'trial' | 'limits' | 'granted'>, trial: TrialSettings, unit: Unit) =>
  u.trial ? (u.limits[unit] ?? trial[unit]) + u.granted[unit] : u.limits[unit];
/** תקרת העלות החודשית שחלה בפועל. null = ברירת המחדל הכללית */
export const costLimitFor = (u: Pick<TrafficUser, 'trial' | 'paid' | 'limits'>, trial: TrialSettings) =>
  u.limits.monthlyUsd ?? (u.trial ? (u.paid ? trial.paidUserUsd : trial.userUsd) : null);
