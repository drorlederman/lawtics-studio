'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { semanticSearch, type SemanticHit } from '@/lib/documents';
import { errorMessage } from '@/lib/types';

/** חיפוש לפי משמעות בכל התיקים שלי בארגון (רק תיקים ששותפו איתי) */
export function CrossCaseSearch({ orgId }: { orgId: string }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SemanticHit[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (q.trim().length < 2) return;
    setBusy(true);
    setError('');
    try {
      const res = await semanticSearch({ orgId, query: q.trim() });
      setHits(res.results);
      setTruncated(res.truncated);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card case-search">
      <form role="search" onSubmit={onSubmit} className="search-row">
        <input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            if (!e.target.value) setHits(null);
          }}
          placeholder="חיפוש לפי משמעות בכל התיקים שלי, למשל: טענת אליבי בעבירות רכוש"
          aria-label="חיפוש בכל התיקים"
        />
        <button className="btn btn-secondary btn-sm" disabled={busy || q.trim().length < 2}>
          {busy ? 'מחפש…' : 'חיפוש בתיקים'}
        </button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {hits && (
        <div className="search-results" aria-live="polite">
          {hits.length === 0 ? (
            <p className="muted">לא נמצאו קטעים קרובים.</p>
          ) : (
            <ul>
              {hits.map((r) => (
                <li key={`${r.caseId}/${r.docId}`}>
                  <Link className="link-btn" href={`/cases/view?id=${encodeURIComponent(r.caseId)}&tab=documents`}>
                    {r.caseTitle} · {r.docTitle}
                  </Link>
                  <span className="muted small">{[r.page && `עמ' ${r.page}`, `התאמה ${Math.round(r.score * 100)}%`].filter(Boolean).join(' · ')}</span>
                  <p className="snippet">{r.snippet}</p>
                </li>
              ))}
            </ul>
          )}
          {truncated && <p className="muted small">החיפוש כלל את 30 התיקים הפעילים ביותר שלך.</p>}
        </div>
      )}
    </section>
  );
}
