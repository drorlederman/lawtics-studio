/**
 * תפקידים והרשאות. הלוגיקה כאן טהורה (בלי Firebase) כדי שאפשר לבדוק אותה ביחידה.
 * כללי האבטחה ב-firestore.rules אוכפים את אותו מודל בצד ה-DB.
 */

export const ORG_ROLES = ['admin', 'partner', 'editor', 'viewer'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const CASE_ROLES = ['owner', 'editor', 'viewer'] as const;
export type CaseRole = (typeof CASE_ROLES)[number];

export const TRACKS = ['judicial', 'private', 'prosecution'] as const;
export type Track = (typeof TRACKS)[number];

export const CASE_TYPES = ['client', 'legal', 'investigation', 'judicial'] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export type MemberStatus = 'active' | 'suspended';

export interface Member {
  role: OrgRole;
  status: MemberStatus;
}

export const isActive = (m: Member | undefined | null): m is Member => !!m && m.status === 'active';

/** ניהול משתמשים, תפקידים והזמנות */
export const canManageMembers = (m: Member | undefined | null) => isActive(m) && m.role === 'admin';

/** פתיחת תיקים */
export const canCreateCase = (m: Member | undefined | null) =>
  isActive(m) && (m.role === 'admin' || m.role === 'partner');

/**
 * שיתוף תיק: רק אחראי התיק (owner), ובתנאי שהוא שותף או מנהל בארגון.
 */
export const canShareCase = (m: Member | undefined | null, caseRole: CaseRole | undefined | null) =>
  canCreateCase(m) && caseRole === 'owner';

/**
 * איזו הרשאת תיק מותר לתת למשתמש לפי התפקיד שלו בארגון.
 * צופה בארגון יכול לקבל רק צפייה; עורך יכול לקבל עריכה או צפייה; owner רק לשותף/מנהל.
 */
export const maxCaseRoleFor = (orgRole: OrgRole): CaseRole => {
  switch (orgRole) {
    case 'admin':
    case 'partner':
      return 'owner';
    case 'editor':
      return 'editor';
    case 'viewer':
      return 'viewer';
  }
};

const caseRank: Record<CaseRole, number> = { viewer: 0, editor: 1, owner: 2 };

export const caseRoleAllowed = (orgRole: OrgRole, requested: CaseRole) =>
  caseRank[requested] <= caseRank[maxCaseRoleFor(orgRole)];

/** מנהל לא יכול להוריד את עצמו אם הוא המנהל הפעיל האחרון */
export const wouldRemoveLastAdmin = (
  activeAdminUids: string[],
  targetUid: string,
  newRole: OrgRole | null,
  newStatus: MemberStatus,
) => {
  const stillAdmin = newRole === 'admin' && newStatus === 'active';
  if (stillAdmin) return false;
  return activeAdminUids.length === 1 && activeAdminUids[0] === targetUid;
};

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** עריכת תיק: הרשאת owner/editor בתיק, ולא צופה ברמת הארגון. זהה ל-canEditCase בכללים. */
export const canEditCase = (m: Member | undefined | null, caseRole: CaseRole | string | undefined | null) =>
  isActive(m) && m.role !== 'viewer' && (caseRole === 'owner' || caseRole === 'editor');
