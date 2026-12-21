'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { call, firebase } from '@/lib/firebase';
import { ORG_ROLE_LABELS, errorMessage, type Member, type OrgRole } from '@/lib/types';

const inviteMember = call<{ orgId: string; email: string; role: OrgRole }, { inviteId: string; link: string }>(
  'inviteMember',
);
const revokeInvite = call<{ orgId: string; inviteId: string }, { ok: true }>('revokeInvite');
const updateMember = call<
  { orgId: string; uid: string; role?: OrgRole; status?: 'active' | 'suspended' },
  { ok: true }
>('updateMember');

const EMAIL_STATUS: Record<string, string> = {
  queued: 'בשליחה',
  sent: 'נשלח',
  failed: 'השליחה נכשלה, העבירו את הקישור ידנית',
  'not-configured': 'לא נשלח (שליחת מיילים לא הוגדרה)',
};

interface Invite {
  id: string;
  email: string;
  role: OrgRole;
  emailStatus?: 'queued' | 'sent' | 'failed' | 'not-configured';
}

const ROLES = Object.keys(ORG_ROLE_LABELS) as OrgRole[];

function Members() {
  const { currentOrg, user } = useAuth();
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OrgRole>('editor');
  const [link, setLink] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const orgId = currentOrg?.orgId;

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!orgId) return;
    let alive = true;
    const { db } = firebase();
    Promise.all([
      getDocs(collection(db, 'orgs', orgId, 'members')),
      getDocs(query(collection(db, 'orgs', orgId, 'invites'), where('status', '==', 'pending'))),
    ])
      .then(([m, i]) => {
        if (!alive) return;
        setMembers(m.docs.map((d) => ({ uid: d.id, ...(d.data() as Omit<Member, 'uid'>) })));
        setInvites(i.docs.map((d) => ({ id: d.id, email: d.get('email'), role: d.get('role'), emailStatus: d.get('emailStatus') })));
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [orgId, version]);

  if (currentOrg?.role !== 'admin') {
    return <p className="error">העמוד זמין למנהלי ארגון בלבד.</p>;
  }

  async function onInvite(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLink('');
    setBusy(true);
    try {
      const r = await inviteMember({ orgId: orgId!, email: email.trim(), role });
      setLink(r.link);
      setEmail('');
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function change(uid: string, patch: { role?: OrgRole; status?: 'active' | 'suspended' }) {
    setError('');
    try {
      await updateMember({ orgId: orgId!, uid, ...patch });
      load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function onRevoke(id: string) {
    setError('');
    try {
      await revokeInvite({ orgId: orgId!, inviteId: id });
      load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <>
      <header className="page-header">
        <div>
          <h1>משתמשים והרשאות</h1>
          <p className="muted">
            התפקיד בארגון קובע מה מותר לעשות. הגישה לכל תיק ניתנת בנפרד, בתוך התיק.
          </p>
        </div>
      </header>

      <section className="card" aria-labelledby="invite-h">
        <h2 id="invite-h">הזמנת משתמש</h2>
        <form className="row" onSubmit={onInvite}>
          <label className="field">
            <span>מייל</span>
            <input type="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <label className="field">
            <span>תפקיד</span>
            <select value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {ORG_ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <button className="btn" disabled={busy}>
            שליחת הזמנה
          </button>
        </form>
        {link && (
          <p className="success" role="status">
            ההזמנה נוצרה ונשלחת במייל. אם בטבלה למטה מופיע &quot;לא נשלח&quot;, העבירו את הקישור בעצמכם:{' '}
            <span className="secret">{link}</span>
          </p>
        )}
        {invites.length > 0 && (
          <div className="table-wrap">
            <table className="stack-table">
              <caption className="sr-only">הזמנות ממתינות</caption>
              <thead>
                <tr>
                  <th>הזמנה ממתינה</th>
                  <th>תפקיד</th>
                  <th>מייל</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {invites.map((i) => (
                  <tr key={i.id}>
                    <td dir="ltr" style={{ textAlign: 'right' }}>{i.email}</td>
                    <td data-label="תפקיד">{ORG_ROLE_LABELS[i.role]}</td>
                    <td data-label="מייל" className={i.emailStatus === 'failed' ? 'error-text' : 'muted'}>
                      {EMAIL_STATUS[i.emailStatus ?? ''] ?? '—'}
                    </td>
                    <td>
                      <button className="link-btn" onClick={() => void onRevoke(i.id)}>
                        ביטול
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-labelledby="members-h">
        <h2 id="members-h">חברי הארגון</h2>
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr>
                <th>שם</th>
                <th>מייל</th>
                <th>תפקיד</th>
                <th>סטטוס</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.uid}>
                  <td className={m.displayName ? '' : 'empty-dash'}>
                    <strong>{m.displayName || '—'}</strong>
                  </td>
                  <td dir="ltr" style={{ textAlign: 'right' }}>
                    {m.email}
                  </td>
                  <td>
                    <select
                      aria-label={`תפקיד של ${m.email}`}
                      value={m.role}
                      onChange={(e) => void change(m.uid, { role: e.target.value as OrgRole })}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ORG_ROLE_LABELS[r]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td data-label="סטטוס" className={m.status === 'suspended' ? 'status-suspended' : ''}>
                    {m.status === 'active' ? 'פעיל' : 'מושעה'}
                  </td>
                  <td>
                    {m.uid !== user?.uid && (
                      <button
                        className="link-btn"
                        onClick={() =>
                          void change(m.uid, { status: m.status === 'active' ? 'suspended' : 'active' })
                        }
                      >
                        {m.status === 'active' ? 'השעיה' : 'הפעלה מחדש'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </section>
    </>
  );
}

export default function MembersPage() {
  return (
    <AppShell>
      <Members />
    </AppShell>
  );
}
