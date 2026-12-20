'use client';

import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { adminFindUser, adminUpdateUser, fmtDate, type PlatformUser } from '@/lib/platform';
import { ORG_ROLE_LABELS, errorMessage, type OrgRole } from '@/lib/types';

function Users() {
  const { platformAdmin, user: me } = useAuth();
  const initial = useSearchParams().get('email') ?? '';
  const [email, setEmail] = useState(initial);
  const [searched, setSearched] = useState(initial);
  const [found, setFound] = useState<PlatformUser | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!platformAdmin || !searched) return;
    let alive = true;
    adminFindUser({ email: searched })
      .then((r) => alive && setFound(r.user))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [platformAdmin, searched, version]);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;

  function onSearch(e: FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setFound(undefined);
    setSearched(email.trim().toLowerCase());
    reload();
  }

  async function act(patch: Parameters<typeof adminUpdateUser>[0], confirmText: string, done: string) {
    if (!window.confirm(confirmText)) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await adminUpdateUser(patch);
      setNotice(done);
      reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const self = found?.uid === me?.uid;

  return (
    <>
      <header className="page-header">
        <div>
          <h1>משתמשים</h1>
          <p className="muted">חיפוש משתמש לפי מייל, חסימה, איפוס אימות דו-שלבי והרשאת מנהל מערכת.</p>
        </div>
      </header>

      <section className="card">
        <form className="row" onSubmit={onSearch}>
          <label className="field" style={{ flex: 1, minWidth: 240 }}>
            <span>מייל</span>
            <input type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <button className="btn">חיפוש</button>
        </form>
      </section>

      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="success" role="status">{notice}</p>}
      {searched && found === undefined && !error && <p className="muted">מחפש…</p>}
      {found === null && <p className="muted">לא נמצא משתמש עם המייל הזה.</p>}

      {found && (
        <>
          <section className="card" aria-labelledby="user-h">
            <h2 id="user-h">
              {found.displayName || found.email}
              {found.disabled && <span className="badge badge-danger">חסום</span>}
              {found.platformAdmin && <span className="badge">מנהל מערכת</span>}
            </h2>
            <dl className="kv">
              <dt>מייל</dt>
              <dd dir="ltr" style={{ textAlign: 'right' }}>
                {found.email} {found.emailVerified ? '' : '(לא אומת)'}
              </dd>
              <dt>אימות דו-שלבי</dt>
              <dd>{found.mfaFactors.length ? `מוגדר (${found.mfaFactors.length})` : 'לא מוגדר'}</dd>
              <dt>נרשם</dt>
              <dd>{fmtDate(found.createdAt)}</dd>
              <dt>כניסה אחרונה</dt>
              <dd>{fmtDate(found.lastSignIn)}</dd>
            </dl>
            <h3 className="sub-h">ארגונים</h3>
            {found.memberships.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                לא חבר באף ארגון.
              </p>
            ) : (
              <ul className="plain-list">
                {found.memberships.map((m) => (
                  <li key={m.orgId}>
                    <Link href={`/admin/orgs/view?id=${encodeURIComponent(m.orgId)}`}>{m.orgName || m.orgId}</Link> ·{' '}
                    {ORG_ROLE_LABELS[m.role as OrgRole] ?? m.role}
                    {m.status !== 'active' && <span className="badge badge-danger">מושעה</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="card danger-zone" aria-labelledby="actions-h">
            <h2 id="actions-h">פעולות על החשבון</h2>
            {self && <p className="muted" style={{ margin: 0 }}>זה החשבון שלך, לכן חלק מהפעולות חסומות.</p>}
            {found.platformAdmin && !self && (
              <p className="muted" style={{ margin: 0 }}>
                כדי לחסום מנהל מערכת או לאפס לו אימות, יש להסיר קודם את הרשאת מנהל המערכת.
              </p>
            )}
            <p className="muted" style={{ margin: 0 }}>כל פעולה מנתקת את המשתמש מכל המכשירים ונרשמת ביומן.</p>
            <div className="row">
              <button
                className="btn btn-secondary"
                disabled={busy || self || found.platformAdmin || !found.mfaFactors.length}
                onClick={() =>
                  void act(
                    { uid: found.uid, resetMfa: true },
                    'לאפס את האימות הדו-שלבי? בכניסה הבאה המשתמש יתבקש להגדיר טלפון מחדש.',
                    'האימות הדו-שלבי אופס.',
                  )
                }
              >
                איפוס אימות דו-שלבי
              </button>
              <button
                className="btn btn-secondary"
                disabled={busy || (self && found.platformAdmin)}
                onClick={() =>
                  void act(
                    { uid: found.uid, platformAdmin: !found.platformAdmin },
                    found.platformAdmin
                      ? 'להסיר את הרשאת מנהל המערכת?'
                      : 'לתת הרשאת מנהל מערכת? המשתמש יוכל לנהל את כל הארגונים והמשתמשים.',
                    found.platformAdmin ? 'ההרשאה הוסרה.' : 'ההרשאה ניתנה.',
                  )
                }
              >
                {found.platformAdmin ? 'הסרת הרשאת מנהל מערכת' : 'הפיכה למנהל מערכת'}
              </button>
              <button
                className={found.disabled ? 'btn' : 'btn btn-danger'}
                disabled={busy || self || (found.platformAdmin && !found.disabled)}
                onClick={() =>
                  void act(
                    { uid: found.uid, disabled: !found.disabled },
                    found.disabled ? 'לבטל את החסימה?' : 'לחסום את החשבון? המשתמש לא יוכל להתחבר.',
                    found.disabled ? 'החסימה בוטלה.' : 'החשבון נחסם.',
                  )
                }
              >
                {found.disabled ? 'ביטול חסימה' : 'חסימת החשבון'}
              </button>
            </div>
          </section>
        </>
      )}
    </>
  );
}

export default function UsersPage() {
  return (
    <AppShell>
      <Suspense>
        <Users />
      </Suspense>
    </AppShell>
  );
}
