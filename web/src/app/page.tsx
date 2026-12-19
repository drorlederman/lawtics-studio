'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';
import { afterAuthPath } from '@/lib/invite';

export default function Home() {
  const { stage } = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (stage === 'loading') return;
    if (stage === 'signedOut') router.replace('/login');
    else if (stage === 'unverifiedEmail') router.replace('/verify-email');
    else if (stage === 'needsMfa') router.replace('/mfa');
    else router.replace(afterAuthPath());
  }, [stage, router]);
  return (
    <div className="center-page">
      <p className="muted">טוען…</p>
    </div>
  );
}
