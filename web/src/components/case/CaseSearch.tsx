'use client';

import { useState, type FormEvent } from 'react';
import { indexCase, searchCase, semanticSearch, type SearchResult, type SemanticHit } from '@/lib/documents';
import { errorMessage, type CaseDoc } from '@/lib/types';

type Mode = 'meaning' | 'exact';

/** חיפוש בתוך מסמכי התיק: לפי משמעות (סמנטי) או לפי מילים מדויקות */
export function CaseSearch({ c, onOpen }: { c: CaseDoc; onOpen?: (docId: string) => void }) {
  const [q, setQ] = useState('');
  const [mode, setMode] = useState<Mode>('meaning');
  const [exact, setExact] = useState<SearchResult[] | null>(null);
  const [hits, setHits] = useState<SemanticHit[] | null>(null);
  const [unindexed, setUnindexed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [error, setError] = useState('');
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';

  async function run(m: Mode = mode) {
    if (q.trim().length < 2) return;
    setBusy(true);
    setError('');
    try {
      if (m === 'exact') {
        const res = await searchCase({ orgId: c.orgId, caseId: c.id, query: q.trim() });
        setExact(res.results);
        setHits(null);
      } else {
        const res = await semanticSearch({ orgId: c.orgId, caseId: c.id, query: q.trim() });
        setHits(res.results);
        setUnindexed(res.unindexed);
        setExact(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onIndex() {
    setIndexing(true);
    setError('');
    try {
      const r = await indexCase({ orgId: c.orgId, caseId: c.id });
      setUnindexed(r.remaining);
      await run('meaning');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setIndexing(false);
    }
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void run();
  };

  return (
    <div className="case-search">
      <form role="search" onSubmit={onSubmit} className="search-row">
        <input
          type="search"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            if (!e.target.value) {
              setExact(null);
              setHits(null);
            }
          }}
          placeholder={mode === 'meaning' ? 'למשל: מה העד אמר על המרחק מהרכב?' : 'מילים מדויקות בתוך מסמכי התיק…'}
          aria-label="חיפוש בתוך מסמכי התיק"
        />
        <div className="seg" role="group" aria-label="סוג החיפוש">
          {(['meaning', 'exact'] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              className="chip"
              aria-pressed={mode === m}
              onClick={() => {
                setMode(m);
                if (q.trim().length >= 2) void run(m);
              }}
            >
              {m === 'meaning' ? 'לפי משמעות' : 'מילים מדויקות'}
            </button>
          ))}
        </div>
        <button className="btn btn-secondary btn-sm" disabled={busy || q.trim().length < 2}>
          {busy ? 'מחפש…' : 'חיפוש'}
        </button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {hits && unindexed > 0 && (
        <p className="notice small">
          {unindexed} מסמכים בתיק עוד לא הוכנו לחיפוש לפי משמעות.{' '}
          {canEdit && (
            <button type="button" className="link-btn" disabled={indexing} onClick={() => void onIndex()}>
              {indexing ? 'מכין…' : 'הכנה לחיפוש'}
            </button>
          )}
        </p>
      )}
      {hits && (
        <div className="search-results" aria-live="polite">
          {hits.length === 0 ? (
            <p className="muted">לא נמצאו קטעים קרובים.</p>
          ) : (
            <ul>
              {hits.map((r) => (
                <li key={r.docId}>
                  <button type="button" className="link-btn" onClick={() => onOpen?.(r.docId)}>
                    {r.docTitle}
                  </button>
                  <span className="muted small">{[r.page && `עמ' ${r.page}`, `התאמה ${Math.round(r.score * 100)}%`].filter(Boolean).join(' · ')}</span>
                  <p className="snippet">{r.snippet}</p>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {exact && (
        <div className="search-results" aria-live="polite">
          {exact.length === 0 ? (
            <p className="muted">לא נמצאו תוצאות.</p>
          ) : (
            <ul>
              {exact.map((r) => (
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
