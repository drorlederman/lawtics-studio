'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { addDoc, collection, getDocs, orderBy, query, serverTimestamp } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { firebase } from '@/lib/firebase';
import { errorMessage, type Client } from '@/lib/types';

function ClientsList() {
  const { user, currentOrg } = useAuth();
  const [clients, setClients] = useState<Client[] | null>(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', idNumber: '', phone: '', email: '', notes: '' });
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);

  const allowed = currentOrg?.role === 'admin' || currentOrg?.role === 'partner';

  useEffect(() => {
    if (!currentOrg || !allowed) return;
    let alive = true;
    getDocs(query(collection(firebase().db, 'orgs', currentOrg.orgId, 'clients'), orderBy('name')))
      .then((s) => alive && setClients(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Client, 'id'>) }))))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [currentOrg, allowed, version]);

  const shown = useMemo(() => {
    const t = q.trim();
    return (clients ?? []).filter((c) => !t || c.name.includes(t) || c.idNumber?.includes(t) || c.phone?.includes(t));
  }, [clients, q]);

  if (!currentOrg) return null;
  if (!allowed) return <p className="error">רשימת הלקוחות זמינה לשותפים ולמנהלי הארגון.</p>;

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    if (!user || !currentOrg) return;
    setBusy(true);
    setError('');
    try {
      const data = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v));
      await addDoc(collection(firebase().db, 'orgs', currentOrg.orgId, 'clients'), {
        ...data,
        createdBy: user.uid,
        createdAt: serverTimestamp(),
      });
      setForm({ name: '', idNumber: '', phone: '', email: '', notes: '' });
      setAdding(false);
      setVersion((v) => v + 1);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  return (
    <>
      <header className="page-header">
        <div>
          <h1>לקוחות</h1>
          <p className="muted">תיקי הלקוח של {currentOrg.orgName}. אפשר לשייך אליהם תיקים משפטיים.</p>
        </div>
        <div className="row">
          <label className="search">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#5A6272" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-4-4" />
            </svg>
            <span className="sr-only">חיפוש לקוח</span>
            <input type="search" placeholder="שם, ת״ז או טלפון" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <button className="btn" onClick={() => setAdding((a) => !a)} aria-expanded={adding}>
            + לקוח חדש
          </button>
        </div>
      </header>

      {adding && (
        <form className="card form" onSubmit={onAdd}>
          <h2>לקוח חדש</h2>
          <div className="row">
            <label className="field">
              <span>שם הלקוח</span>
              <input value={form.name} onChange={set('name')} required maxLength={300} />
            </label>
            <label className="field">
              <span>ת״ז / ח״פ</span>
              <input value={form.idNumber} onChange={set('idNumber')} maxLength={20} dir="ltr" />
            </label>
          </div>
          <div className="row">
            <label className="field">
              <span>טלפון</span>
              <input type="tel" value={form.phone} onChange={set('phone')} maxLength={30} dir="ltr" />
            </label>
            <label className="field">
              <span>מייל</span>
              <input type="email" value={form.email} onChange={set('email')} maxLength={200} dir="ltr" />
            </label>
          </div>
          <label className="field">
            <span>הערות</span>
            <textarea rows={3} value={form.notes} onChange={set('notes')} maxLength={5000} />
          </label>
          <div className="dialog-actions">
            <button className="btn" disabled={busy}>
              שמירה
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setAdding(false)}>
              ביטול
            </button>
          </div>
        </form>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      {clients === null && !error && <p className="muted">טוען…</p>}
      {clients !== null && shown.length === 0 && (
        <div className="card empty">
          <h2>{clients.length ? 'לא נמצאו לקוחות מתאימים' : 'עדיין אין לקוחות'}</h2>
        </div>
      )}
      {shown.length > 0 && (
        <div className="card table-wrap">
          <table className="stack-table">
            <thead>
              <tr>
                <th>שם</th>
                <th>ת״ז / ח״פ</th>
                <th>טלפון</th>
                <th>מייל</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => (
                <tr key={c.id}>
                  <td>
                    <strong>{c.name}</strong>
                  </td>
                  <td data-label="ת״ז / ח״פ">
                    <span dir="ltr">{c.idNumber}</span>
                  </td>
                  <td data-label="טלפון">
                    <span dir="ltr">{c.phone}</span>
                  </td>
                  <td data-label="מייל">
                    <span dir="ltr">{c.email}</span>
                  </td>
                  <td>
                    <Link href={`/cases/new?client=${encodeURIComponent(c.id)}`}>פתיחת תיק</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default function ClientsPage() {
  return (
    <AppShell>
      <ClientsList />
    </AppShell>
  );
}
