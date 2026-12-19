'use client';

import Link from 'next/link';
import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { collection, getDocs } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { getCase } from '@/lib/cases';
import { call, firebase } from '@/lib/firebase';
import {
  CASE_ROLE_LABELS,
  CASE_TYPE_LABELS,
  TRACK_LABELS,
  errorMessage,
  type CaseDoc,
  type CaseRole,
  type Member,
} from '@/lib/types';

const shareCase = call<{ orgId: string; caseId: string; uid: string; role: CaseRole }, { ok: true }>('shareCase');
const unshareCase = call<{ orgId: string; caseId: string; uid: string }, { ok: true }>('unshareCase');

const allowedRoles: Record<Member['role'], CaseRole[]> = {
  admin: ['owner', 'editor', 'viewer'],
  partner: ['owner', 'editor', 'viewer'],
  editor: ['editor', 'viewer'],
  viewer: ['viewer'],
};

function Sharing({ c }: { c: CaseDoc }) {
  const { user } = useAuth();
  const [access, setAccess] = useState<{ uid: string; role: CaseRole }[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [uid, setUid] = useState('');
  const [role, setRole] = useState<CaseRole>('editor');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    let alive = true;
    const { db } = firebase();
    Promise.all([
      getDocs(collection(db, 'orgs', c.orgId, 'cases', c.id, 'access')),
      getDocs(collection(db, 'orgs', c.orgId, 'members')),
    ])
      .then(([a, m]) => {
        if (!alive) return;
        setAccess(a.docs.map((d) => ({ uid: d.id, role: d.get('role') as CaseRole })));
        setMembers(m.docs.map((d) => ({ uid: d.id, ...(d.data() as Omit<Member, 'uid'>) })));
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [c.orgId, c.id, version]);

  const nameOf = (id: string) => {
    const m = members.find((x) => x.uid === id);
    return m?.displayName || m?.email || id;
  };
  const candidates = members.filter((m) => m.status === 'active' && !access.some((a) => a.uid === m.uid));
  const selected = members.find((m) => m.uid === uid);

  async function onShare(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await shareCase({ orgId: c.orgId, caseId: c.id, uid, role });
      setUid('');
      load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onRemove(target: string) {
    if (!confirm(`להסיר את הגישה של ${nameOf(target)} לתיק?`)) return;
    setError('');
    try {
      await unshareCase({ orgId: c.orgId, caseId: c.id, uid: target });
      load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <section className="card" aria-labelledby="sharing-h">
      <h2 id="sharing-h">גישה לתיק</h2>
      <p className="muted">רק משתמשים שמופיעים כאן רואים את התיק, גם אם הם חברים בארגון.</p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>משתמש</th>
              <th>הרשאה</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {access.map((a) => (
              <tr key={a.uid}>
                <td>{nameOf(a.uid)}</td>
                <td>{CASE_ROLE_LABELS[a.role]}</td>
                <td>
                  {a.uid !== user?.uid && (
                    <button className="link-btn" onClick={() => void onRemove(a.uid)}>
                      הסרה
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {candidates.length > 0 && (
        <form className="row" onSubmit={onShare}>
          <label className="field">
            <span>שיתוף עם</span>
            <select value={uid} onChange={(e) => setUid(e.target.value)} required>
              <option value="">בחירת משתמש</option>
              {candidates.map((m) => (
                <option key={m.uid} value={m.uid}>
                  {m.displayName || m.email}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>הרשאה</span>
            <select value={role} onChange={(e) => setRole(e.target.value as CaseRole)}>
              {(selected ? allowedRoles[selected.role] : (['owner', 'editor', 'viewer'] as CaseRole[])).map((r) => (
                <option key={r} value={r}>
                  {CASE_ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <button className="btn" disabled={busy || !uid}>
            שיתוף
          </button>
        </form>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function CaseView() {
  const params = useSearchParams();
  const id = params.get('id');
  const { user, currentOrg } = useAuth();
  const [c, setC] = useState<CaseDoc | null | undefined>(undefined);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id || !user || !currentOrg) return;
    getCase(currentOrg.orgId, id, user.uid)
      .then(setC)
      .catch((e) => {
        setError(errorMessage(e));
        setC(null);
      });
  }, [id, user, currentOrg]);

  if (c === undefined) return <p className="muted">טוען…</p>;
  if (!c)
    return (
      <div className="card empty">
        <h2>התיק לא נמצא או שאין לך גישה אליו</h2>
        {error && <p className="muted">{error}</p>}
        <Link href="/cases">חזרה לתיקים</Link>
      </div>
    );

  const canShare = c.myRole === 'owner' && (currentOrg?.role === 'admin' || currentOrg?.role === 'partner');

  return (
    <>
      <header className="page-header">
        <div>
          <span className={`tag tag-${c.track}`}>{TRACK_LABELS[c.track]}</span>
          <h1 style={{ marginTop: 8 }}>{c.title}</h1>
          <p className="muted">ההרשאה שלך: {CASE_ROLE_LABELS[c.myRole]}</p>
        </div>
        <Link className="btn btn-secondary" href="/cases">
          חזרה לתיקים
        </Link>
      </header>
      <section className="card" aria-labelledby="details-h">
        <h2 id="details-h">פרטי התיק</h2>
        <dl className="details">
          <dt>סוג</dt>
          <dd>{CASE_TYPE_LABELS[c.caseType]}</dd>
          {c.field && (
            <>
              <dt>תחום</dt>
              <dd>{c.field}</dd>
            </>
          )}
          {c.caseNumber && (
            <>
              <dt>מספר הליך</dt>
              <dd>{c.caseNumber}</dd>
            </>
          )}
          {c.court && (
            <>
              <dt>ערכאה</dt>
              <dd>{c.court}</dd>
            </>
          )}
          {c.judge && (
            <>
              <dt>שופט/ת</dt>
              <dd>{c.judge}</dd>
            </>
          )}
          {!!c.parties?.length && (
            <>
              <dt>צדדים</dt>
              <dd>{c.parties.map((p) => (p.role ? `${p.name} (${p.role})` : p.name)).join(' · ')}</dd>
            </>
          )}
          {!!c.tags?.length && (
            <>
              <dt>תגיות</dt>
              <dd>{c.tags.map((t) => `#${t}`).join(' ')}</dd>
            </>
          )}
        </dl>
      </section>
      <section className="card">
        <h2>מסמכים וטיוטות</h2>
        <p className="muted">העלאת מסמכים, סיווג אוטומטי וציר זמן ייבנו בשלב 2.</p>
      </section>
      {canShare && <Sharing c={c} />}
    </>
  );
}

export default function CaseViewPage() {
  return (
    <AppShell>
      <Suspense>
        <CaseView />
      </Suspense>
    </AppShell>
  );
}
