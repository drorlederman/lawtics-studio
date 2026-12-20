import { isEmulator, REGION } from '../config';
import { db, FieldValue } from '../lib/firebase';
import type { Track } from '../lib/roles';
import { classify, type Classification } from './classify';
import { docTypesFor } from './doctypes';
import { extractText, type Extracted } from './extract';

/** הגדרות משותפות לפונקציות עיבוד קבצים */
export const PROCESS_OPTS = { region: REGION, memory: '2GiB' as const, timeoutSeconds: 540 };

/** עיבוד שנתקע (למשל פונקציה שנקטעה) משתחרר אחרי הזמן הזה */
const LEASE_MS = 10 * 60 * 1000;

export const projectId = () => process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? '';

/** באמולטור אין גישה ל-Document AI ול-Vertex; מחלצים רק טקסט פשוט ומסווגים בדמה */
export async function extract(buf: Buffer, contentType: string): Promise<Extracted> {
  if (isEmulator() && !['text/plain', 'application/rtf'].includes(contentType) && !contentType.includes('wordprocessingml')) {
    return { text: '', method: 'none', note: 'emulator' };
  }
  return extractText(projectId(), buf, contentType);
}

export async function runClassify(text: string, fileName: string, track: Track): Promise<Classification> {
  if (isEmulator()) {
    return {
      title: fileName.replace(/\.[^.]+$/, ''),
      docType: 'אחר',
      docDate: '',
      party: '',
      field: 'אחר',
      topics: [],
      summary: `סיכום לדוגמה (אמולטור): ${text.slice(0, 120)}`,
      events: [],
    };
  }
  return classify(projectId(), { text, fileName, allowedTypes: docTypesFor(track) });
}

/**
 * תופס את הרשומה לעיבוד בטרנזקציה, כדי ששתי ריצות במקביל לא יעבדו אותה פעמיים.
 * מחזיר null אם הרשומה לא קיימת או כבר בעיבוד.
 */
export async function claim<T>(ref: FirebaseFirestore.DocumentReference): Promise<T | null> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const started = snap.get('processingStartedAt') as FirebaseFirestore.Timestamp | undefined;
    if (snap.get('status') === 'processing' && started && Date.now() - started.toMillis() < LEASE_MS) return null;
    tx.update(ref, {
      status: 'processing',
      processingStartedAt: FieldValue.serverTimestamp(),
      processingError: FieldValue.delete(),
      processingErrorDetail: FieldValue.delete(),
    });
    return snap.data() as T;
  });
}
