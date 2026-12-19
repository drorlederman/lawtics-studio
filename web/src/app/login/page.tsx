'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import {
  getMultiFactorResolver,
  signInWithEmailAndPassword,
  TotpMultiFactorGenerator,
  type MultiFactorError,
  type MultiFactorResolver,
} from 'firebase/auth';
import { AuthCard } from '@/components/AuthCard';
import { GoogleButton, OrDivider, signInWithGoogle } from '@/components/GoogleButton';
import { useAuth } from '@/lib/auth';
import { firebase } from '@/lib/firebase';
import { finishSmsSignIn, startSmsSignIn } from '@/lib/sms-mfa';
import { afterAuthPath } from '@/lib/invite';
import { errorMessage } from '@/lib/types';

export default function LoginPage() {
  const { stage } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [resolver, setResolver] = useState<MultiFactorResolver | null>(null);
  const [smsVerificationId, setSmsVerificationId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (stage === 'ready') router.replace(afterAuthPath());
    else if (stage === 'unverifiedEmail') router.replace('/verify-email');
    else if (stage === 'needsMfa') router.replace('/mfa');
  }, [stage, router]);

  // כניסה בסיסמה או עם Google; אם לחשבון יש גורם שני, עוברים לשלב הקוד
  async function attempt(signIn: () => Promise<unknown>) {
    setError('');
    setBusy(true);
    try {
      await signIn();
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'auth/multi-factor-auth-required') {
        const r = getMultiFactorResolver(firebase().auth, err as MultiFactorError);
        setResolver(r);
        const phoneHint = r.hints.find((h) => h.factorId === 'phone');
        if (phoneHint && !r.hints.some((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID)) {
          setSmsVerificationId(await startSmsSignIn(r, phoneHint));
        }
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  function onPassword(e: FormEvent) {
    e.preventDefault();
    void attempt(() => signInWithEmailAndPassword(firebase().auth, email.trim(), password));
  }

  async function onCode(e: FormEvent) {
    e.preventDefault();
    if (!resolver) return;
    setError('');
    setBusy(true);
    try {
      if (smsVerificationId) {
        await finishSmsSignIn(resolver, smsVerificationId, code.trim());
        return;
      }
      const hint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
      if (!hint) throw new Error('לא נמצא אמצעי אימות מתאים לחשבון');
      const assertion = TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code.trim());
      await resolver.resolveSignIn(assertion);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (resolver) {
    return (
      <AuthCard
        title="אימות דו-שלבי"
        subtitle={smsVerificationId ? 'הקלידו את הקוד שנשלח ב-SMS' : 'הקלידו את הקוד בן 6 הספרות מאפליקציית האימות'}
      >
        <form className="form" onSubmit={onCode}>
          <label className="field">
            <span>קוד אימות</span>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              dir="ltr"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              autoFocus
            />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn" disabled={busy}>אימות וכניסה</button>
          <button type="button" className="link-btn" onClick={() => setResolver(null)}>
            חזרה
          </button>
        </form>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="כניסה" subtitle="ההרשמה ל-Lawtics Studio היא בהזמנה בלבד">
      <GoogleButton onClick={() => void attempt(signInWithGoogle)} disabled={busy} />
      <OrDivider />
      <form className="form" onSubmit={onPassword}>
        <label className="field">
          <span>מייל</span>
          <input type="email" dir="ltr" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label className="field">
          <span>סיסמה</span>
          <input
            type="password"
            dir="ltr"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" disabled={busy}>כניסה עם סיסמה</button>
        <Link className="auth-link" href="/reset-password">שכחתי סיסמה</Link>
      </form>
      <div id="recaptcha-container" />
    </AuthCard>
  );
}
