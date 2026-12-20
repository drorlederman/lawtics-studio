'use client';

import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import {
  USAGE_LABELS,
  adminGetOrg,
  adminSetMemberRole,
  adminUpdateOrg,
  fmtDate,
  type OrgDetail,
  type UsageAction,
} from '@/lib/platform';
import { ORG_ROLE_LABELS, TRACK_LABELS, errorMessage, type OrgRole, type Track } from '@/lib/types';

const ROLES = Object.keys(ORG_ROLE_LABELS) as OrgRole[];
const TRACKS = Object.keys(TRACK_LABELS) as Track[];

function OrgView() {
  const { platformAdmin } = useAuth();
  const orgId = useSearchParams().get('id') ?? '';
  const [org, setOrg] = useState<OrgDetail | null>(null);
  const [name, setName] = useState('');
  const [tracks, setTracks] = useState<Track[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!platformAdmin || !orgId) return;
    let alive = true;
    adminGetOrg({ orgId })
      .then((o) => {
        if (!alive) return;
        setOrg(o);
        setName(o.name);
        setTracks(o.tracks);
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [platformAdmin, orgId, version]);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;
  if (!orgId) return <p className="error">לא נבחר ארגון.</p>;

  async function run(fn: () => Promise<unknown>, done: string) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await fn();
      setNotice(done);
      reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function onSave(e: FormEvent) {
    e.preventDefault();
    void run(() => adminUpdateOrg({ orgId, name: name.trim(), tracks }), 'הפרטים נשמרו.');
  }

  function onStatus() {
    if (!org) return;
    const suspend = org.status === 'active';
    const msg = suspend
      ? `להשעות את "${org.name}"? כל המשתמשים הפעילים בארגון ינותקו מהתיקים עד להחזרה.`
      : `להחזיר את "${org.name}" לפעילות? רק משתמשים שהושעו בגלל השעיית הארגון יחזרו.`;
    if (!window.confirm(msg)) return;
    void run(
      () => adminUpdateOrg({ orgId, status: suspend ? 'suspended' : 'active' }),
      suspend ? 'הארגון הושעה.' : 'הארגון הוחזר לפעילות.',
    );
  }

  return (
    <>
      <p>
        <Link href="/admin/orgs">→ כל הארגונים</Link>
      </p>
      <header className="page-header">
        <div>
          <h1>
            {org?.name || 'ארגון'}
            {org?.status === 'suspended' && <span className="badge badge-danger">מושעה</span>}
          </h1>
          {org && <p className="muted">נוצר ב-{fmtDate(org.createdAt)}</p>}
        </div>
      </header>

      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="success" role="status">{notice}</p>}
      {!org && !error && <p className="muted">טוען…</p>}

      {org && (
        <>
          <div className="stats" role="list">
            <div className="stat" role="listitem">
              <strong>{org.members.length}</strong>
              <span>משתמשים</span>
            </div>
            <div className="stat" role="listitem">
              <strong>{org.cases}</strong>
              <span>תיקים</span>
            </div>
            {(Object.keys(USAGE_LABELS) as UsageAction[]).map((k) => (
              <div className="stat" role="listitem" key={k}>
                <strong>{org.usage[k] ?? 0}</strong>
                <span>{USAGE_LABELS[k]} (30 יום)</span>
              </div>
            ))}
          </div>

          <section className="card" aria-labelledby="details-h">
            <h2 id="details-h">פרטי הארגון</h2>
            <form className="form" onSubmit={onSave}>
              <label className="field">
                <span>שם</span>
                <input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={200} />
              </label>
              <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                <legend style={{ fontWeight: 500, marginBottom: 8 }}>נתיבים</legend>
                <div className="chips">
                  {TRACKS.map((t) => (
                    <button
                      type="button"
                      key={t}
                      className="chip"
                      aria-pressed={tracks.includes(t)}
                      onClick={() => setTracks((ts) => (ts.includes(t) ? ts.filter((x) => x !== t) : [...ts, t]))}
                    >
                      {TRACK_LABELS[t]}
                    </button>
                  ))}
                </div>
              </fieldset>
              <div className="row">
                <button className="btn" disabled={busy || !tracks.length}>
                  שמירה
                </button>
              </div>
            </form>
          </section>

          <section className="card" aria-labelledby="members-h">
            <h2 id="members-h">משתמשים</h2>
            <p className="muted" style={{ margin: 0 }}>
              שינוי התפקיד כאן מיועד בעיקר למינוי מנהל ארגון חדש. הגישה לתיקים לא משתנה.
            </p>
            <div className="table-wrap">
              <table className="stack-table">
                <thead>
                  <tr>
                    <th>שם</th>
                    <th>מייל</th>
                    <th>תפקיד</th>
                    <th>סטטוס</th>
                  </tr>
                </thead>
                <tbody>
                  {org.members.map((m) => (
                    <tr key={m.uid}>
                      <td className={m.displayName ? '' : 'empty-dash'}>
                        <strong>{m.displayName || '—'}</strong>
                      </td>
                      <td dir="ltr" style={{ textAlign: 'right' }}>
                        <Link href={`/admin/users?email=${encodeURIComponent(m.email)}`}>{m.email}</Link>
                      </td>
                      <td>
                        <select
                          aria-label={`תפקיד של ${m.email}`}
                          value={m.role}
                          disabled={busy}
                          onChange={(e) =>
                            void run(
                              () => adminSetMemberRole({ orgId, uid: m.uid, role: e.target.value as OrgRole }),
                              'התפקיד עודכן.',
                            )
                          }
                        >
                          {ROLES.map((r) => (
                            <option key={r} value={r}>
                              {ORG_ROLE_LABELS[r]}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td data-label="סטטוס">
                        {m.status === 'active' ? (
                          <span className="badge badge-ok">פעיל</span>
                        ) : (
                          <span className="badge badge-danger">מושעה</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {org.invites.length > 0 && (
              <>
                <h3 className="sub-h">הזמנות ממתינות</h3>
                <ul className="plain-list">
                  {org.invites.map((i) => (
                    <li key={i.id}>
                      <span dir="ltr">{i.email}</span> · {ORG_ROLE_LABELS[i.role]} · בתוקף עד {fmtDate(i.expiresAt)}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          <section className="card danger-zone" aria-labelledby="status-h">
            <h2 id="status-h">{org.status === 'active' ? 'השעיית הארגון' : 'החזרת הארגון לפעילות'}</h2>
            <p className="muted" style={{ margin: 0 }}>
              {org.status === 'active'
                ? 'השעיה חוסמת את כל המשתמשים בארגון ואת קבלת ההזמנות. הנתונים נשמרים.'
                : 'החזרה משחררת רק את המשתמשים שהושעו בגלל השעיית הארגון. משתמשים שהושעו בנפרד נשארים מושעים.'}
            </p>
            <div className="row">
              <button className={org.status === 'active' ? 'btn btn-danger' : 'btn'} disabled={busy} onClick={onStatus}>
                {org.status === 'active' ? 'השעיה' : 'החזרה לפעילות'}
              </button>
            </div>
          </section>
        </>
      )}
    </>
  );
}

export default function OrgViewPage() {
  return (
    <AppShell>
      <Suspense>
        <OrgView />
      </Suspense>
    </AppShell>
  );
}
