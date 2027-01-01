'use client';

import { useCallback, useEffect, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { billingStatus, cancelSubscription, fmtIls, startCheckout, type BillingStatus } from '@/lib/billing';
import { fmtDate, fmtNum, type Unit } from '@/lib/platform';
import { errorMessage } from '@/lib/types';

const UNITS: Unit[] = ['drafts', 'edits', 'documents'];
const WHAT: Record<Unit, string> = { drafts: 'מסמכים', edits: 'סבבי תיקונים', documents: 'קבצים להעלאה' };
const MAIL = 'info@lawtics.co.il';

function Billing() {
  const [s, setS] = useState<BillingStatus>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    () =>
      billingStatus({})
        .then(setS)
        .catch((e) => setError(errorMessage(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const sub = s?.subscription;
  return (
    <div className="stack">
      <header>
        <h1>התוכנית שלי</h1>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="success" role="status">{notice}</p>}
      {!s && !error && <p className="muted">טוען…</p>}
      {s && !s.eligible && <p>אין צורך בתשלום בחשבון הזה.</p>}

      {s?.left && (
        <section className="card" aria-labelledby="left-h">
          <h2 id="left-h">מה נשאר לך</h2>
          <dl className="kv">
            {UNITS.map((u) => (
              <div key={u} style={{ display: 'contents' }}>
                <dt>{WHAT[u]}</dt>
                <dd>{s.left![u] === null ? 'בלי הגבלה' : fmtNum(s.left![u]!)}</dd>
              </div>
            ))}
          </dl>
          <p className="muted small">המכסה החינמית מתחדשת בתחילת כל חודש. מה שנקנה ולא נוצל נשמר.</p>
        </section>
      )}

      {sub && (
        <section className="card stack" aria-labelledby="sub-h">
          <h2 id="sub-h">המנוי שלי</h2>
          <p>
            {sub.name}, {fmtIls(sub.priceIls)} לחודש.{' '}
            {sub.status === 'active' && 'המנוי פעיל ומתחדש כל חודש.'}
            {sub.status === 'failed' && 'החיוב האחרון לא עבר. אפשר לבטל את המנוי ולהצטרף שוב עם כרטיס אחר.'}
            {sub.status === 'canceled' && 'המנוי בוטל ולא יהיו חיובים נוספים. מה שכבר קנית נשאר שלך.'}
          </p>
          {sub.status !== 'canceled' && (
            <div>
              <button
                className="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  if (window.confirm('לבטל את המנוי? לא יהיו חיובים נוספים, ומה שכבר קנית נשאר שלך.')) {
                    void run(async () => {
                      await cancelSubscription({});
                      await load();
                      setNotice('המנוי בוטל.');
                    });
                  }
                }}
              >
                ביטול המנוי
              </button>
            </div>
          )}
        </section>
      )}

      {s?.eligible && (
        <section className="card stack" aria-labelledby="buy-h">
          <h2 id="buy-h">להמשיך להשתמש</h2>
          {s.plans.length === 0 ? (
            <p>
              כדי להגדיל את המכסה, כתבו לנו ל-<a href={`mailto:${MAIL}`} dir="ltr">{MAIL}</a>.
            </p>
          ) : (
            <div className="grid-2">
              {s.plans.map((p) => (
                <div key={p.id} className="stack">
                  <h3 className="sub-h">{p.name}</h3>
                  <p style={{ margin: 0 }}>
                    <strong>{fmtIls(p.priceIls!)}</strong> {p.id === 'monthly' ? 'לחודש, מתחדש עד שמבטלים' : 'תשלום חד-פעמי'}, כולל מע&quot;מ
                  </p>
                  <ul>
                    {UNITS.filter((u) => p[u] > 0).map((u) => (
                      <li key={u}>
                        {fmtNum(p[u])} {WHAT[u]}
                        {p.id === 'monthly' ? ' בכל חודש' : ''}
                      </li>
                    ))}
                  </ul>
                  <div>
                    <button
                      className="btn"
                      disabled={busy || (p.id === 'monthly' && !!sub && sub.status !== 'canceled')}
                      onClick={() => void run(async () => window.location.assign((await startCheckout({ planId: p.id })).url))}
                    >
                      {p.id === 'monthly' ? 'הצטרפות למנוי' : 'קנייה'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {s.plans.length > 0 && <p className="muted small">מה שלא נוצל נשמר. התשלום בדף מאובטח של חברת הסליקה, ופרטי הכרטיס לא נשמרים אצלנו.</p>}
        </section>
      )}

      {!!s?.payments.length && (
        <section className="card" aria-labelledby="pay-h">
          <h2 id="pay-h">תשלומים</h2>
          <ul className="plain-list">
            {s.payments.map((p, i) => (
              <li key={i}>
                {p.name} · <bdi>{fmtIls(p.amountIls)}</bdi> {p.status === 'refunded' && <span className="badge">הוחזר</span>}{' '}
                <span className="muted small">{fmtDate(p.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

export default function BillingPage() {
  return (
    <AppShell>
      <Billing />
    </AppShell>
  );
}
