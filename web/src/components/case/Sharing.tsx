'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { useAuth } from '@/lib/auth';
import { call, firebase } from '@/lib/firebase';
import { setCaseMessaging } from '@/lib/messaging';
import { CASE_ROLE_LABELS, errorMessage, type CaseDoc, type CaseRole, type Member } from '@/lib/types';

const shareCase = call<{ orgId: string; caseId: string; uid: string; role: CaseRole }, { ok: true }>('shareCase');
const unshareCase = call<{ orgId: string; caseId: string; uid: string }, { ok: true }>('unshareCase');

const allowedRoles: Record<Member['role'], CaseRole[]> = {
  admin: ['owner', 'editor', 'viewer'],
  partner: ['owner', 'editor', 'viewer'],
  editor: ['editor', 'viewer'],
  viewer: ['viewer'],
};

export function Sharing({ c }: { c: CaseDoc }) {
  const { user } = useAuth();
  const [access, setAccess] = useState<{ uid: string; role: CaseRole }[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [uid, setUid] = useState('');
  const [role, setRole] = useState<CaseRole>('editor');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [messaging, setMessaging] = useState(c.messaging === true);
  async function onMessaging(enabled: boolean) {
    setError('');
    setBusy(true);
    try {
      await setCaseMessaging({ orgId: c.orgId, caseId: c.id, enabled });
      setMessaging(enabled);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    let alive = true;
    const { db } = firebase();
    Promise.all([
      getDocs(collection(db, 'orgs', c.orgId, 'cases', c.id, 'access')),
      getDocs(collection(db, 'orgs', c.orgId, 'members')),
      getDoc(doc(db, 'orgs', c.orgId, 'cases', c.id)),
    ])
      .then(([a, m, fresh]) => {
        if (!alive) return;
        setMessaging(fresh.get('messaging') === true);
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
      <h3>טלגרם</h3>
      <label className="check">
        <input type="checkbox" checked={messaging} disabled={busy} onChange={(e) => void onMessaging(e.target.checked)} />
        <span>עבודה על התיק דרך טלגרם</span>
      </label>
      <p className="muted small">
        מי שיש לו הרשאת עריכה בתיק וחיבר טלגרם יוכל לשלוח אליו מסמכים ולקבל ממנו קבצים בצ&apos;אט. הקבצים וההודעות נשמרים גם בטלגרם,
        מחוץ למערכת. לא מומלץ לתיקים רגישים במיוחד.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

