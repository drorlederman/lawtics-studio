'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { sendEmailVerification } from 'firebase/auth';
import { AuthCard } from '@/components/AuthCard';
import { useAuth } from '@/lib/auth';
import { firebase } from '@/lib/firebase';
import { errorMessage } from '@/lib/types';

export default function VerifyEmailPage() {
  const { stage, user, logout } = useAuth();
  const router = useRouter();
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (stage === 'signedOut') router.replace('/login');
    else if (stage === 'needsMfa') router.replace('/mfa');
    else if (stage === 'ready') router.replace('/');
  }, [stage, router]);

  async function resend() {
    setError('');
    try {
      const u = firebase().auth.currentUser;
      if (u) await sendEmailVerification(u);
      setMsg('נשלח מייל אימות חדש');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function checked() {
    const u = firebase().auth.currentUser;
    if (!u) return;
    await u.reload();
    if (u.emailVerified) {
      await u.getIdToken(true); // מעדכן את הטוקן ומפעיל מעבר לשלב הבא
    } else {
      setError('המייל עדיין לא אומת. לחצו על הקישור שנשלח אליכם');
    }
  }

  return (
    <AuthCard title="אימות כתובת המייל" subtitle={`שלחנו קישור אימות אל ${user?.email ?? ''}`}>
      <p>אחרי הלחיצה על הקישור במייל, חזרו לכאן והמשיכו.</p>
      {msg && <p className="success" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn" onClick={() => void checked()}>אימתתי, להמשיך</button>
      <button className="btn btn-secondary" onClick={() => void resend()}>שליחה חוזרת</button>
      <button className="link-btn" onClick={() => void logout()}>יציאה</button>
    </AuthCard>
  );
}
