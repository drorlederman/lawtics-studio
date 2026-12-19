'use client';

import { useEffect, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth';

/**
 * שומר על דפי האפליקציה: מפנה לכניסה, לאימות מייל או להגדרת אימות דו-שלבי לפי הצורך.
 * זו נוחות בלבד; האכיפה האמיתית בכללי האבטחה ובפונקציות.
 */
export function Gate({ children }: { children: ReactNode }) {
  const { stage } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (stage === 'signedOut') router.replace('/login');
    else if (stage === 'unverifiedEmail') router.replace('/verify-email');
    else if (stage === 'needsMfa') router.replace('/mfa');
  }, [stage, router]);

  if (stage !== 'ready') {
    return (
      <div className="center-page" aria-busy="true">
        <p className="muted">טוען…</p>
      </div>
    );
  }
  return <>{children}</>;
}
