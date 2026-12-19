'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { multiFactor, signOut, TotpMultiFactorGenerator, type TotpSecret } from 'firebase/auth';
import QRCode from 'qrcode';
import { AuthCard } from '@/components/AuthCard';
import { useAuth } from '@/lib/auth';
import { firebase, useEmulators } from '@/lib/firebase';
import { finishSmsEnrollment, startSmsEnrollment } from '@/lib/sms-mfa';
import { errorMessage } from '@/lib/types';

/**
 * הגדרת אימות דו-שלבי (TOTP: Google Authenticator, Microsoft Authenticator, 1Password וכו').
 * חובה לכל משתמש לפני גישה לנתונים.
 */
export default function MfaPage() {
  const { stage, user, logout } = useAuth();
  const router = useRouter();
  const [secret, setSecret] = useState<TotpSecret | null>(null);
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (stage === 'signedOut') router.replace('/login');
    else if (stage === 'unverifiedEmail') router.replace('/verify-email');
    else if (stage === 'ready') router.replace('/');
  }, [stage, router]);

  const [phone, setPhone] = useState('+972500000001');
  const [smsId, setSmsId] = useState('');

  async function afterEnroll() {
    const token = await user!.getIdTokenResult(true);
    if (!token.signInSecondFactor) {
      // אם הטוקן לא עודכן, נכנסים מחדש עם הקוד
      await signOut(firebase().auth);
      router.replace('/login');
    }
  }

  async function smsStart(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    setError('');
    try {
      setSmsId(await startSmsEnrollment(user, phone));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function smsFinish(e: FormEvent) {
    e.preventDefault();
    if (!user) return;
    setError('');
    try {
      await finishSmsEnrollment(user, smsId, code.trim());
      await afterEnroll();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  const alreadyEnrolled = user ? multiFactor(user).enrolledFactors.length > 0 : false;

  async function start() {
    if (!user) return;
    setError('');
    setBusy(true);
    try {
      const session = await multiFactor(user).getSession();
      const s = await TotpMultiFactorGenerator.generateSecret(session);
      setSecret(s);
      const url = s.generateQrCodeUrl(user.email ?? 'user', 'Lawtics Studio');
      setQr(await QRCode.toDataURL(url, { margin: 1, width: 400 }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function enroll(e: FormEvent) {
    e.preventDefault();
    if (!user || !secret) return;
    setError('');
    setBusy(true);
    try {
      const assertion = TotpMultiFactorGenerator.assertionForEnrollment(secret, code.trim());
      await multiFactor(user).enroll(assertion, 'אפליקציית אימות');
      await afterEnroll();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (alreadyEnrolled) {
    return (
      <AuthCard title="אימות דו-שלבי" subtitle="לחשבון כבר מוגדר אימות דו-שלבי. יש להתחבר מחדש עם הקוד.">
        <button className="btn" onClick={() => void logout()}>
          כניסה מחדש
        </button>
      </AuthCard>
    );
  }

  if (useEmulators) {
    return (
      <AuthCard title="אימות דו-שלבי (פיתוח מקומי)" subtitle="האמולטור לא תומך ב-TOTP, לכן בפיתוח משתמשים ב-SMS. הקוד מופיע בלוג של האמולטור.">
        {!smsId ? (
          <form className="form" onSubmit={smsStart}>
            <label className="field">
              <span>מספר טלפון</span>
              <input dir="ltr" value={phone} onChange={(e) => setPhone(e.target.value)} required />
            </label>
            <button className="btn">שליחת קוד</button>
          </form>
        ) : (
          <form className="form" onSubmit={smsFinish}>
            <label className="field">
              <span>קוד</span>
              <input dir="ltr" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} required />
            </label>
            <button className="btn">אישור</button>
          </form>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div id="recaptcha-container" />
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="הגדרת אימות דו-שלבי"
      subtitle="כדי להגן על התיקים, כל כניסה ל-Lawtics Studio דורשת קוד מאפליקציית אימות בטלפון."
    >
      {!secret ? (
        <>
          <ol>
            <li>התקינו אפליקציית אימות (Google Authenticator, Microsoft Authenticator או דומה).</li>
            <li>סרקו את הקוד שיוצג.</li>
            <li>הקלידו את הקוד בן 6 הספרות.</li>
          </ol>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn" onClick={() => void start()} disabled={busy}>
            התחלה
          </button>
        </>
      ) : (
        <form className="form" onSubmit={enroll}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="qr" src={qr} alt="קוד QR להגדרת אפליקציית האימות" />
          <details>
            <summary>לא מצליחים לסרוק? הזנה ידנית</summary>
            <p className="secret">{secret.secretKey}</p>
          </details>
          <label className="field">
            <span>קוד מהאפליקציה</span>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              dir="ltr"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn" disabled={busy}>
            אישור
          </button>
        </form>
      )}
      <button className="link-btn" onClick={() => void logout()}>
        יציאה
      </button>
    </AuthCard>
  );
}
