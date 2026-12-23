'use client';

import Link from 'next/link';
import { Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { createUserWithEmailAndPassword, sendEmailVerification, updateProfile } from 'firebase/auth';
import { AuthCard } from '@/components/AuthCard';
import { GoogleButton, OrDivider, signInWithGoogle } from '@/components/GoogleButton';
import { useAuth } from '@/lib/auth';
import { call, firebase } from '@/lib/firebase';
import { clearInviteToken, getInviteToken, saveInviteToken } from '@/lib/invite';
import { errorMessage } from '@/lib/types';

const acceptInvite = call<{ token: string }, { orgId: string; orgName: string; fromBot?: boolean }>('acceptInvite');

function InviteFlow() {
  const params = useSearchParams();
  const router = useRouter();
  const { stage, refreshMemberships, setCurrentOrg } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState<string | null>(null);
  const [fromBot, setFromBot] = useState(false);
  const accepting = useRef(false);

  // שומרים את הטוקן לאורך שלבי ההרשמה (אימות מייל, הגדרת MFA)
  useEffect(() => {
    const t = params.get('token');
    if (t) {
      saveInviteToken(t);
      router.replace('/invite');
    }
  }, [params, router]);

  useEffect(() => {
    if (stage === 'unverifiedEmail') router.replace('/verify-email');
    else if (stage === 'needsMfa') router.replace('/mfa');
  }, [stage, router]);

  // כשהמשתמש מוכן (מייל מאומת + MFA), מצרפים אותו לארגון
  useEffect(() => {
    const token = getInviteToken();
    if (stage !== 'ready' || !token || accepting.current) return;
    accepting.current = true;
    acceptInvite({ token })
      .then(async (r) => {
        clearInviteToken();
        await refreshMemberships();
        setCurrentOrg(r.orgId);
        setFromBot(r.fromBot === true);
        setJoined(r.orgName);
      })
      .catch((e) => {
        clearInviteToken();
        setError(errorMessage(e));
      });
  }, [stage, refreshMemberships, setCurrentOrg]);

  async function signup(e: FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 12) {
      setError('הסיסמה צריכה להיות באורך 12 תווים לפחות');
      return;
    }
    setBusy(true);
    try {
      const cred = await createUserWithEmailAndPassword(firebase().auth, email.trim(), password);
      if (name.trim()) await updateProfile(cred.user, { displayName: name.trim() });
      await sendEmailVerification(cred.user);
      router.replace('/verify-email');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  // Google: המייל כבר מאומת. beforeCreate בודק שיש הזמנה לכתובת, ואז ממשיכים להגדרת אימות דו-שלבי
  async function google() {
    setError('');
    setBusy(true);
    try {
      await signInWithGoogle();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (joined && fromBot) {
    return (
      <AuthCard title="ברוכים הבאים" subtitle="המסמכים שלך מהצ'אט נמצאים עכשיו בחשבון">
        <Link className="btn" href="/cases">
          לתיקים שלי
        </Link>
        <Link href="/messaging">להמשיך לעבוד גם בטלגרם: חיבור החשבון</Link>
      </AuthCard>
    );
  }

  if (joined) {
    return (
      <AuthCard title="ברוכים הבאים" subtitle={`הצטרפתם לארגון ${joined}`}>
        <Link className="btn" href="/cases">
          לתיקים
        </Link>
      </AuthCard>
    );
  }

  if (stage === 'ready' || stage === 'loading') {
    return (
      <AuthCard title="קבלת הזמנה">
        {error ? (
          <>
            <p className="error" role="alert">{error}</p>
            <Link href="/cases">המשך</Link>
          </>
        ) : (
          <p className="muted">מצטרפים לארגון…</p>
        )}
      </AuthCard>
    );
  }

  return (
    <AuthCard title="הוזמנתם ל-Lawtics Studio" subtitle="צרו חשבון עם כתובת המייל שאליה נשלחה ההזמנה">
      <GoogleButton onClick={() => void google()} disabled={busy} label="הצטרפות עם Google" />
      <OrDivider />
      <form className="form" onSubmit={signup}>
        <label className="field">
          <span>שם מלא</span>
          <input autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="field">
          <span>מייל</span>
          <input type="email" dir="ltr" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label className="field">
          <span>סיסמה (12 תווים לפחות)</span>
          <input
            type="password"
            dir="ltr"
            autoComplete="new-password"
            minLength={12}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn" disabled={busy}>
          יצירת חשבון
        </button>
        <p className="muted">
          כבר יש לכם חשבון? <Link href="/login">כניסה</Link>, וההזמנה תתקבל אחרי הכניסה.
        </p>
      </form>
    </AuthCard>
  );
}

export default function InvitePage() {
  return (
    <Suspense>
      <InviteFlow />
    </Suspense>
  );
}
