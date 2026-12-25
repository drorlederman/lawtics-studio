import type { Request } from 'firebase-functions/v2/https';
import { isEmulator } from '../config';

/** מה שספק הסליקה מודיע לנו, אחרי שהחיבור אליו אימת שההודעה באמת ממנו */
export type PaymentEvent =
  | { kind: 'paid'; paymentId: string; chargeId: string; amountIls: number; subscriptionRef?: string }
  | { kind: 'renewed'; subscriptionRef: string; chargeId: string; amountIls: number }
  | { kind: 'refunded'; chargeId: string }
  | { kind: 'renewalFailed'; subscriptionRef: string };

export interface Checkout {
  paymentId: string;
  name: string;
  amountIls: number;
  email: string;
  monthly: boolean;
}

/** פרטי הכרטיס מוזנים רק בדף של הספק ולא עוברים דרכנו */
export interface PaymentProvider {
  checkout(c: Checkout): Promise<string>;
  /** null אם ההודעה לא מאומתת */
  parse(req: Request): Promise<PaymentEvent | null>;
  /** מנוי שכבר הסתיים אצל הספק נחשב הצלחה, אחרת אי אפשר יהיה לסגור אותו אצלנו */
  cancel(subscriptionRef: string): Promise<void>;
}

const emulator: PaymentProvider = {
  checkout: async (c) => `http://localhost/pay/${c.paymentId}`,
  parse: async (req) => (req.get('x-emulator-secret') === 'emulator' ? (req.body as PaymentEvent) : null),
  cancel: async (ref) => {
    if (ref === 'a-stuck') throw new Error('provider refused');
  },
};

/** הספק הפעיל. עד שנבחר ספק אין מכירה בפרודקשן: הדף לא מציג כפתורים והפונקציות מסרבות. */
export const provider = (): PaymentProvider | null => (isEmulator() ? emulator : null);
