'use client';

import { useState, type FormEvent } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { call } from '@/lib/firebase';
import { TRACK_LABELS, errorMessage, type Track } from '@/lib/types';

const createOrganization = call<
  { name: string; tracks: Track[]; adminEmail: string },
  { orgId: string; inviteLink?: string }
>('createOrganization');

function NewOrg() {
  const { platformAdmin, user, refreshMemberships } = useAuth();
  const [name, setName] = useState('');
  const [adminEmail, setAdminEmail] = useState(user?.email ?? '');
  const [tracks, setTracks] = useState<Track[]>(['private']);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;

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
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-header">
        <h1>ארגון חדש</h1>
      </header>
      <form className="card form" onSubmit={onSubmit}>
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
    </>
  );
}

export default function OrgsPage() {
  return (
    <AppShell>
      <NewOrg />
    </AppShell>
  );
}
