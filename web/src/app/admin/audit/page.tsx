'use client';

import { useEffect, useMemo, useState } from 'react';
import { collection, doc, getDoc, getDocs, type QueryDocumentSnapshot } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { firebase } from '@/lib/firebase';
import { AUDIT_GROUPS, AUDIT_LABELS, loadAudit, type AuditEntry } from '@/lib/audit';
import { CASE_ROLE_LABELS, ORG_ROLE_LABELS, errorMessage, type CaseRole, type OrgRole } from '@/lib/types';

const roleLabel = (action: string, role: string) =>
  (action.startsWith('case.') ? CASE_ROLE_LABELS[role as CaseRole] : ORG_ROLE_LABELS[role as OrgRole]) ?? role;

function AuditLog() {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.orgId;
  const [group, setGroup] = useState('');
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [last, setLast] = useState<QueryDocumentSnapshot>();
  const [names, setNames] = useState<Record<string, string>>({});
  const [cases, setCases] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const actions = useMemo(() => (group ? AUDIT_GROUPS[group] : undefined), [group]);

  // שמות המשתמשים בארגון, כדי להציג שם במקום מזהה
  useEffect(() => {
    if (!orgId) return;
    getDocs(collection(firebase().db, 'orgs', orgId, 'members'))
      .then((s) => setNames(Object.fromEntries(s.docs.map((d) => [d.id, (d.get('displayName') as string) || (d.get('email') as string) || d.id]))))
      .catch(() => undefined);
  }, [orgId]);

  useEffect(() => {
    if (!orgId) return;
    let alive = true;
    loadAudit(orgId, { actions })
      .then((r) => {
        if (!alive) return;
        setEntries(r.entries);
        setLast(r.last);
      })
      .catch((e) => alive && setError(errorMessage(e)))
      .finally(() => alive && setBusy(false));
    return () => {
      alive = false;
    };
  }, [orgId, actions]);

  // שם התיק מוצג רק אם למנהל עצמו יש גישה לתיק (חומות סיניות); אחרת רק המזהה
  useEffect(() => {
    if (!orgId) return;
    const missing = [...new Set(entries.map((e) => e.caseId).filter((c): c is string => !!c && !(c in cases)))];
    if (!missing.length) return;
    Promise.all(
      missing.map((id) =>
        getDoc(doc(firebase().db, 'orgs', orgId, 'cases', id))
          .then((s) => [id, s.exists() ? (s.get('title') as string) : ''] as const)
          .catch(() => [id, ''] as const),
      ),
    ).then((pairs) => setCases((c) => ({ ...c, ...Object.fromEntries(pairs) })));
  }, [orgId, entries, cases]);

  async function more() {
    if (!orgId || !last) return;
    setBusy(true);
    try {
      const r = await loadAudit(orgId, { actions }, last);
      setEntries((e) => [...e, ...r.entries]);
      setLast(r.last);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const who = (uid?: string) => (uid ? (names[uid] ?? uid) : '');

  return (
    <>
      <header className="page-header">
        <div>
          <h1>יומן פעולות</h1>
          <p className="muted">
            הרשאות, שיתופים, העלאות, ניסוח, צפייה והורדה. היומן נכתב רק מהשרת ואי אפשר לשנות או למחוק אותו. צפייה והורדה נרשמות כשהן נעשות דרך האפליקציה. שמות של תיקים שאין לך גישה אליהם לא מוצגים.
          </p>
        </div>
      </header>
      <div className="row">
        <label className="field">
          <span>סינון</span>
          <select value={group} onChange={(e) => {
              setBusy(true);
              setError('');
              setGroup(e.target.value);
            }}>
            <option value="">כל הפעולות</option>
            {Object.keys(AUDIT_GROUPS).map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <section className="card">
        {entries.length === 0 && !busy && <p className="muted">אין רשומות.</p>}
        {entries.length > 0 && (
          <div className="table-wrap">
            <table className="stack-table">
              <thead>
                <tr>
                  <th>מתי</th>
                  <th>פעולה</th>
                  <th>מי</th>
                  <th>תיק</th>
                  <th>פרטים</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td className="muted small">{e.at?.toDate().toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}</td>
                    <td>
                      <strong>{AUDIT_LABELS[e.action] ?? e.action}</strong>
                    </td>
                    <td data-label="מי">{who(e.actorUid)}</td>
                    <td data-label="תיק">{e.caseId ? cases[e.caseId] || <span className="muted small">{e.caseId}</span> : ''}</td>
                    <td className="small" data-label="פרטים">
                      {e.targetUid && who(e.targetUid)}
                      {e.targetEmail && e.targetEmail}
                      {typeof e.details?.role === 'string' && ` · ${roleLabel(e.action, e.details.role)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {last && (
          <button className="btn btn-secondary" disabled={busy} onClick={() => void more()}>
            {busy ? 'טוען…' : 'עוד'}
          </button>
        )}
      </section>
    </>
  );
}

export default function AuditPage() {
  return (
    <AppShell>
      <AuditLog />
    </AppShell>
  );
}
