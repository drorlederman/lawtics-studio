export type OrgRole = 'admin' | 'partner' | 'editor' | 'viewer';
export type CaseRole = 'owner' | 'editor' | 'viewer';
export type Track = 'judicial' | 'private' | 'prosecution';
export type CaseType = 'client' | 'legal' | 'investigation' | 'judicial';

export const ORG_ROLE_LABELS: Record<OrgRole, string> = {
  admin: 'מנהל ארגון',
  partner: 'שותף / אחראי תיק',
  editor: 'עורך',
  viewer: 'צופה',
};

export const CASE_ROLE_LABELS: Record<CaseRole, string> = {
  owner: 'אחראי תיק',
  editor: 'עורך',
  viewer: 'צופה',
};

export const TRACK_LABELS: Record<Track, string> = {
  judicial: 'שיפוטי',
  private: 'עריכת דין פרטית',
  prosecution: 'תביעה משטרתית',
};

export const CASE_TYPE_LABELS: Record<CaseType, string> = {
  client: 'תיק לקוח',
  legal: 'תיק משפטי (הליך)',
  investigation: 'תיק חקירה / תביעה',
  judicial: 'תיק שיפוטי',
};

export const LEGAL_FIELDS = [
  'אזרחי',
  'פלילי',
  'משפחה',
  'מנהלי',
  'עבודה',
  'מקרקעין',
  'חוזים',
  'נזיקין',
  'מסחרי',
  'אחר',
];

export interface Membership {
  orgId: string;
  orgName: string;
  role: OrgRole;
  tracks: Track[];
  plan: string | null;
}

export interface Member {
  uid: string;
  email: string;
  displayName?: string | null;
  role: OrgRole;
  status: 'active' | 'suspended';
}

export interface Deadline {
  date: string; // YYYY-MM-DD
  title: string;
}

export interface Client {
  id: string;
  name: string;
  idNumber?: string;
  phone?: string;
  email?: string;
  notes?: string;
  createdBy: string;
}

export interface CaseDoc {
  id: string;
  orgId: string;
  title: string;
  track: Track;
  caseType: CaseType;
  field?: string;
  tags?: string[];
  caseNumber?: string;
  court?: string;
  judge?: string;
  parties?: { name: string; role: string }[];
  /** מטעם מי כותבים בתיק. נקבע בשיחה עם הבוט */
  represents?: string;
  status: string;
  clientId?: string;
  deadlines?: Deadline[];
  notes?: string;
  updatedAt?: unknown;
  /** אחראי התיק אישר לעבוד עליו דרך טלגרם */
  messaging?: boolean;
  myRole: CaseRole;
}

/** הודעת שגיאה קריאה מ-Firebase */
export function errorMessage(e: unknown): string {
  const err = e as { code?: string; message?: string };
  const map: Record<string, string> = {
    'auth/invalid-credential': 'מייל או סיסמה שגויים',
    'auth/wrong-password': 'מייל או סיסמה שגויים',
    'auth/user-not-found': 'מייל או סיסמה שגויים',
    'auth/too-many-requests': 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות',
    'auth/invalid-verification-code': 'הקוד שגוי',
    'auth/requires-recent-login': 'מטעמי אבטחה יש להתחבר מחדש ולנסות שוב',
    'auth/weak-password': 'הסיסמה חלשה מדי (לפחות 12 תווים)',
    'auth/email-already-in-use': 'כבר קיים חשבון עם המייל הזה. היכנסו במקום להירשם',
    'auth/unverified-email': 'יש לאמת את כתובת המייל לפני הגדרת אימות דו-שלבי',
    'auth/popup-closed-by-user': 'חלון הכניסה של Google נסגר לפני שהכניסה הושלמה',
    'auth/cancelled-popup-request': 'חלון הכניסה של Google נסגר לפני שהכניסה הושלמה',
    'auth/popup-blocked': 'הדפדפן חסם את חלון הכניסה של Google. אפשרו חלונות קופצים לאתר ונסו שוב',
    'auth/account-exists-with-different-credential': 'כבר קיים חשבון עם המייל הזה. היכנסו בסיסמה',
    'auth/operation-not-allowed': 'שיטת הכניסה הזו אינה מופעלת',
  };
  if (err.code && map[err.code]) return map[err.code];
  if (err.message?.includes('ההרשמה אפשרית רק בהזמנה')) return 'ההרשמה אפשרית רק בהזמנה';
  return err.message || 'אירעה שגיאה';
}
