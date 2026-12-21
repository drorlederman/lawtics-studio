'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { CrossCaseSearch } from '@/components/CrossCaseSearch';
import { listMyCases } from '@/lib/cases';
import { CASE_TYPE_LABELS, TRACK_LABELS, errorMessage, type CaseDoc, type Track } from '@/lib/types';

function formatDate(ts: unknown): string {
  const d = ts && typeof (ts as { toDate?: () => Date }).toDate === 'function' ? (ts as { toDate: () => Date }).toDate() : null;
  return d ? d.toLocaleDateString('he-IL', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
}

function CasesList() {
  const { user, currentOrg, memberships } = useAuth();
  const [cases, setCases] = useState<CaseDoc[] | null>(null);
  const [error, setError] = useState('');
  const [track, setTrack] = useState<Track | 'all'>('all');
  const [q, setQ] = useState('');

  useEffect(() => {
    if (!user || !currentOrg) return;
    let alive = true;
    listMyCases(currentOrg.orgId, user.uid)
      .then((c) => alive && setCases(c))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [user, currentOrg]);

  const shown = useMemo(() => {
    const term = q.trim();
    return (cases ?? []).filter(
      (c) =>
        (track === 'all' || c.track === track) &&
        (!term ||
          c.title.includes(term) ||
          c.caseNumber?.includes(term) ||
          c.parties?.some((p) => p.name.includes(term))),
    );
  }, [cases, track, q]);

  if (!memberships.length) {
    return (
      <div className="card empty">
        <h2>אינכם חברים עדיין באף ארגון</h2>
        <p className="muted">בקשו ממנהל המשרד לשלוח לכם הזמנה.</p>
      </div>
    );
  }

  const canCreate = currentOrg?.role === 'admin' || currentOrg?.role === 'partner';
  const tracks = currentOrg?.tracks.length ? currentOrg.tracks : (Object.keys(TRACK_LABELS) as Track[]);

  return (
    <>
      <header className="page-header">
        <div>
          <h1>התיקים שלי</h1>
          <p className="muted">כל התיקים ששותפו איתך ב{currentOrg?.orgName}</p>
        </div>
        <div className="row">
          <label className="search">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#5A6272" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-4-4" />
            </svg>
            <span className="sr-only">חיפוש</span>
            <input type="search" placeholder="חיפוש תיק, צד, מספר הליך" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          {canCreate && (
            <Link className="btn" href="/cases/new">
              + תיק חדש
            </Link>
          )}
        </div>
      </header>

      {currentOrg && (cases?.length ?? 0) > 0 && <CrossCaseSearch orgId={currentOrg.orgId} />}

      {tracks.length > 1 && (
        <div className="chips" role="group" aria-label="סינון לפי נתיב">
          <button className="chip" aria-pressed={track === 'all'} onClick={() => setTrack('all')}>
            כל הנתיבים
          </button>
          {tracks.map((t) => (
            <button key={t} className="chip" aria-pressed={track === t} onClick={() => setTrack(t)}>
              {TRACK_LABELS[t]}
            </button>
          ))}
        </div>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      {cases === null && !error && <p className="muted">טוען תיקים…</p>}
      {cases !== null && shown.length === 0 && (
        <div className="card empty">
          <span className="empty-icon" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M3 7h6l2 2h10v10H3z" />
            </svg>
          </span>
          <h2>{cases.length ? 'לא נמצאו תיקים מתאימים' : 'עדיין אין תיקים ששותפו איתך'}</h2>
          {canCreate && !cases.length && <p className="muted">פתחו תיק חדש כדי להתחיל.</p>}
        </div>
      )}

      <div className="case-grid">
        {shown.map((c) => (
          <Link key={c.id} className="case-card" href={`/cases/view?id=${encodeURIComponent(c.id)}`}>
            <div className="top">
              <span className={`tag tag-${c.track}`}>{TRACK_LABELS[c.track]}</span>
              {formatDate(c.updatedAt) && <span className="updated">{formatDate(c.updatedAt)}</span>}
            </div>
            <div>
              <div className="title">{c.title}</div>
              <div className="meta">
                {[CASE_TYPE_LABELS[c.caseType], c.court, c.caseNumber].filter(Boolean).join(' · ')}
              </div>
            </div>
            <div className="foot">
              <span>{c.field || 'ללא תחום'}</span>
              {c.tags?.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}
            </div>
          </Link>
        ))}
      </div>
    </>
  );
}

export default function CasesPage() {
  return (
    <AppShell>
      <CasesList />
    </AppShell>
  );
}
