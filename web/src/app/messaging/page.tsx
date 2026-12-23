'use client';

import { useCallback, useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { adminSetTelegram, channelStatus, createChannelLink, revokeChannelLink, type ChannelStatus } from '@/lib/messaging';
import { errorMessage } from '@/lib/types';

function Messaging() {
  const { platformAdmin } = useAuth();
  const [s, setS] = useState<ChannelStatus | null>(null);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      channelStatus({})
        .then(setS)
        .catch((e) => setError(errorMessage(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  // אחרי יצירת קישור החיבור מסתיים בטלגרם; כשחוזרים לדף מציגים את המצב המעודכן
  useEffect(() => {
    const onFocus = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onFocus);
    return () => document.removeEventListener('visibilitychange', onFocus);
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError('');
    setBusy(true);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <header>
        <h1>עבודה בטלגרם</h1>
        <p className="muted">שולחים מסמכים לתיק, מבקשים מסמך חדש ומקבלים תיקונים מסומנים ב-Word, הכול בצ&apos;אט.</p>
      </header>
      {error && <p className="error" role="alert">{error}</p>}

      {s && (
        <section className="card stack" aria-labelledby="link-h">
          <h2 id="link-h">החיבור שלי</h2>
          {!s.enabled ? (
            <p className="muted">החיבור לטלגרם עדיין לא הופעל במערכת.</p>
          ) : (
            <>
              {s.link ? (
                <p>
                  מחובר לחשבון הטלגרם: <strong>{s.link.name || 'ללא שם'}</strong>. החיבור בתוקף עד{' '}
                  {new Date(s.link.expiresAt).toLocaleDateString('he-IL')}. אם זה לא החשבון שלך, נתקו אותו מיד.
                </p>
              ) : (
                <p>הטלגרם עדיין לא מחובר.</p>
              )}
              {url ? (
                <div className="stack">
                  <p>
                    לחצו על הכפתור, ובטלגרם לחצו &quot;התחלה&quot; (Start). הקישור אישי, תקף 10 דקות ולשימוש אחד. אל תעבירו אותו לאף אחד.
                  </p>
                  <div>
                    <a className="btn" href={url} target="_blank" rel="noopener noreferrer" onClick={() => setTimeout(() => setUrl(''), 1000)}>
                      פתיחת טלגרם
                    </a>
                  </div>
                </div>
              ) : (
                <div className="row">
                  <button className="btn" disabled={busy} onClick={() => void run(async () => setUrl((await createChannelLink({})).url))}>
                    {s.link ? 'חידוש החיבור' : 'חיבור לטלגרם'}
                  </button>
                  {s.link && (
                    <button className="btn btn-danger" disabled={busy} onClick={() => void run(() => revokeChannelLink({}))}>
                      ניתוק
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          <p className="muted small">
            רק תיקים שאחראי התיק אישר זמינים בטלגרם: בתיק, בלשונית השיתוף, מסמנים &quot;עבודה על התיק דרך טלגרם&quot;.
          </p>
        </section>
      )}

      {s && platformAdmin && (
        <section className="card stack" aria-labelledby="admin-h">
          <h2 id="admin-h">ניהול מערכת: הבוט</h2>
          <p>{s.enabled ? <>הבוט פעיל: <span dir="ltr">@{s.botUsername}</span></> : 'הבוט כבוי.'}</p>
          <p className="muted small">
            לפני ההפעלה הראשונה יוצרים בוט אצל <span dir="ltr">@BotFather</span> בטלגרם ושומרים את הטוקן שלו ב-Secret Manager בשם{' '}
            <code dir="ltr">TELEGRAM_BOT_TOKEN</code>. כיבוי עוצר מיד קבלה ושליחה של הודעות לכל המשתמשים.
          </p>
          <div className="row">
            <button className="btn" disabled={busy} onClick={() => void run(() => adminSetTelegram({ enabled: true }))}>
              {s.enabled ? 'הגדרה מחדש' : 'הפעלת הבוט'}
            </button>
            {s.enabled && (
              <button className="btn btn-danger" disabled={busy} onClick={() => void run(() => adminSetTelegram({ enabled: false }))}>
                כיבוי הבוט
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

export default function MessagingPage() {
  return (
    <AppShell>
      <Messaging />
    </AppShell>
  );
}
