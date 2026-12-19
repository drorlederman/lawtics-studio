'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { sendPasswordResetEmail } from 'firebase/auth';
import { AuthCard } from '@/components/AuthCard';
import { firebase } from '@/lib/firebase';

export default function ResetPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    try {
      await sendPasswordResetEmail(firebase().auth, email.trim());
    } catch {
      // לא חושפים אם המייל קיים במערכת
    }
    setSent(true);
  }

  return (
    <AuthCard title="איפוס סיסמה">
      {sent ? (
        <p className="success" role="status">אם קיים חשבון עם המייל הזה, נשלח אליו קישור לאיפוס.</p>
      ) : (
        <form className="form" onSubmit={onSubmit}>
          <label className="field">
            <span>מייל</span>
            <input type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <button className="btn">שליחת קישור</button>
        </form>
      )}
      <Link href="/login">חזרה לכניסה</Link>
    </AuthCard>
  );
}
