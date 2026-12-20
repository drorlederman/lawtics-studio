'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { call } from '@/lib/firebase';
import { USAGE_LABELS, adminListOrgs, fmtDate, type OrgRow, type UsageAction } from '@/lib/platform';
import { TRACK_LABELS, errorMessage, type Track } from '@/lib/types';

const createOrganization = call<
  { name: string; tracks: Track[]; adminEmail: string },
  { orgId: string; inviteLink?: string }
>('createOrganization');

function NewOrg({ onCreated }: { onCreated: () => void }) {
  const { platformAdmin, user, refreshMemberships } = useAuth();
  const [name, setName] = useState('');
  const [adminEmail, setAdminEmail] = useState(user?.email ?? '');
  const [tracks, setTracks] = useState<Track[]>(['private']);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (!platformAdmin) return null;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setResult('');
    setBusy(true);
    try {
      const r = await createOrganization({ name: name.trim(), tracks, adminEmail: adminEmail.trim() });
      await refreshMemberships();
      setResult(r.inviteLink ? `הארגון נוצר. קישור הזמנה למנהל: ${r.inviteLink}` : 'הארגון נוצר ואתם המנהלים שלו.');
      setName('');
      onCreated();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="new-org-h">
      <h2 id="new-org-h">ארגון חדש</h2>
      <form className="form" onSubmit={onSubmit}>
        <label className="field">
          <span>שם הארגון (משרד, לשכה, יחידת תביעות)</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 500, marginBottom: 8 }}>נתיבים</legend>
          <div className="chips">
            {(Object.keys(TRACK_LABELS) as Track[]).map((t) => (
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
        <label className="field">
          <span>מייל מנהל הארגון</span>
          <input type="email" dir="ltr" value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} required />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        {result && <p className="success" role="status">{result}</p>}
        <div className="row">
          <button className="btn" disabled={busy || !tracks.length}>
            יצירה
          </button>
        </div>
      </form>
    </section>
  );
}

const USAGE_KEYS = Object.keys(USAGE_LABELS) as UsageAction[];

function OrgList() {
  const { platformAdmin } = useAuth();
  const [orgs, setOrgs] = useState<OrgRow[] | null>(null);
  const [days, setDays] = useState(30);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!platformAdmin) return;
    let alive = true;
    adminListOrgs({})
      .then((r) => {
        if (!alive) return;
        setOrgs(r.orgs);
        setDays(r.usageDays);
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [platformAdmin, version]);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;

  const q = filter.trim();
  const shown = (orgs ?? []).filter((o) => !q || o.name.includes(q));
  const total = (k: UsageAction) => (orgs ?? []).reduce((n, o) => n + (o.usage[k] ?? 0), 0);

  return (
    <>
      <header className="page-header">
        <div>
          <h1>ארגונים</h1>
          <p className="muted">
            ניהול המערכת רואה רק נתוני ארגון ומספרים. תוכן התיקים והמסמכים לא נגיש מכאן.
          </p>
        </div>
      </header>

      {orgs && (
        <div className="stats" role="list">
          <div className="stat" role="listitem">
            <strong>{orgs.length}</strong>
            <span>ארגונים</span>
          </div>
          <div className="stat" role="listitem">
            <strong>{orgs.reduce((n, o) => n + o.members, 0)}</strong>
            <span>משתמשים</span>
          </div>
          {USAGE_KEYS.map((k) => (
            <div className="stat" role="listitem" key={k}>
              <strong>{total(k)}</strong>
              <span>
                {USAGE_LABELS[k]} ({days} יום)
              </span>
            </div>
          ))}
        </div>
      )}

      <section className="card" aria-labelledby="orgs-h">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 id="orgs-h">כל הארגונים</h2>
          <label className="field" style={{ minWidth: 220 }}>
            <span className="sr-only">סינון לפי שם</span>
            <input placeholder="סינון לפי שם" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {!orgs && !error && <p className="muted">טוען…</p>}
        {orgs && shown.length === 0 && <p className="muted">אין ארגונים להצגה.</p>}
        {shown.length > 0 && (
          <div className="table-wrap">
            <table className="stack-table">
              <thead>
                <tr>
                  <th>ארגון</th>
                  <th>נתיבים</th>
                  <th>משתמשים</th>
                  <th>תיקים</th>
                  {USAGE_KEYS.map((k) => (
                    <th key={k}>{USAGE_LABELS[k]}</th>
                  ))}
                  <th>נוצר</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link href={`/admin/orgs/view?id=${encodeURIComponent(o.id)}`}>
                        <strong>{o.name || o.id}</strong>
                      </Link>
                      {o.status === 'suspended' && <span className="badge badge-danger">מושעה</span>}
                    </td>
                    <td data-label="נתיבים">{o.tracks.map((t) => TRACK_LABELS[t] ?? t).join(', ')}</td>
                    <td data-label="משתמשים">{o.members}</td>
                    <td data-label="תיקים">{o.cases}</td>
                    {USAGE_KEYS.map((k) => (
                      <td key={k} data-label={USAGE_LABELS[k]}>
                        {o.usage[k] ?? 0}
                      </td>
                    ))}
                    <td data-label="נוצר">{fmtDate(o.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted" style={{ fontSize: 13 }}>
          השימוש נספר לפי יומן הפעולות של כל ארגון ב-{days} הימים האחרונים.
        </p>
      </section>

      <NewOrg onCreated={() => setVersion((v) => v + 1)} />
    </>
  );
}

export default function OrgsPage() {
  return (
    <AppShell>
      <OrgList />
    </AppShell>
  );
}
