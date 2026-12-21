'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

const KEY = 'lawtics.storageNotice';

/** הודעה על אחסון חיוני בלבד. אין עוגיות פרסום או אנליטיקה, ולכן זו הודעה ולא בקשת הסכמה */
export function StorageNotice() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- נקרא רק בדפדפן, אחרי הטעינה
    setShow(localStorage.getItem(KEY) !== '1');
  }, []);
  if (!show) return null;
  return (
    <div className="storage-notice" role="region" aria-label="הודעה על עוגיות">
      <p>
        המערכת משתמשת רק בעוגיות ובאחסון שנחוצים להתחברות ולאבטחה. אין כאן פרסומות, מעקב או אנליטיקה.{' '}
        <Link href="/privacy">פרטים</Link>
      </p>
      <button
        className="btn btn-secondary"
        onClick={() => {
          localStorage.setItem(KEY, '1');
          setShow(false);
        }}
      >
        הבנתי
      </button>
    </div>
  );
}
