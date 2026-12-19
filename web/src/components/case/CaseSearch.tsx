'use client';

import { useState, type FormEvent } from 'react';
import { searchCase, type SearchResult } from '@/lib/documents';
import { errorMessage, type CaseDoc } from '@/lib/types';

/** חיפוש בטקסט של כל מסמכי התיק (כולל טקסט שחולץ בסריקה) */
export function CaseSearch({ c, onOpen }: { c: CaseDoc; onOpen?: (docId: string) => void }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (q.trim().length < 2) return;
    setBusy(true);
    setError('');
    try {
      const res = await searchCase({ orgId: c.orgId, caseId: c.id, query: q.trim() });
      setResults(res.results);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="case-search">
      <form role="search" onSubmit={onSubmit} className="search-row">
        <input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            if (!e.target.value) setResults(null);
          }}
          placeholder="חיפוש בתוך מסמכי התיק…"
          aria-label="חיפוש בתוך מסמכי התיק"
        />
        <button className="btn btn-secondary btn-sm" disabled={busy || q.trim().length < 2}>
          {busy ? 'מחפש…' : 'חיפוש'}
        </button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {results && (
        <div className="search-results" aria-live="polite">
          {results.length === 0 ? (
            <p className="muted">לא נמצאו תוצאות.</p>
          ) : (
            <ul>
              {results.map((r) => (
                <li key={r.docId}>
                  <button type="button" className="link-btn" onClick={() => onOpen?.(r.docId)}>
                    {r.title}
                  </button>
                  <span className="muted small">
                    {[r.docType, r.count ? `${r.count} מופעים` : 'התאמה בפרטי המסמך'].filter(Boolean).join(' · ')}
                  </span>
                  {r.snippets.map((s, i) => (
                    <p key={i} className="snippet">{s}</p>
                  ))}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
