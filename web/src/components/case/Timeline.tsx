'use client';

import { useEffect, useMemo, useState } from 'react';
import { listTimeline, watchDocuments, type CaseDocument, type TimelineEvent } from '@/lib/documents';
import { errorMessage, type CaseDoc } from '@/lib/types';

function fmtDate(d: string) {
  const [y, m, day] = d.split('-');
  return y && m && day ? `${day}.${m}.${y}` : d;
}

/**
 * ציר הזמן של התיק: אירועים שזוהו אוטומטית במסמכים, ומסמכים מתוארכים.
 */
export function Timeline({ c }: { c: CaseDoc }) {
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  const [docs, setDocs] = useState<CaseDocument[]>([]);
  const [error, setError] = useState('');

  useEffect(() => watchDocuments(c.orgId, c.id, setDocs, (e) => setError(errorMessage(e))), [c.orgId, c.id]);

  // טוענים מחדש כשמסמך מסיים עיבוד
  const readyKey = docs.filter((d) => d.status === 'ready').map((d) => d.id).join(',');
  useEffect(() => {
    let alive = true;
    listTimeline(c.orgId, c.id)
      .then((e) => alive && setEvents(e))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [c.orgId, c.id, readyKey]);

  const byId = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);

  const items = useMemo(() => {
    const fromDocs = docs
      .filter((d) => d.docDate && !d.versionOf)
      .map((d) => ({ key: `doc-${d.id}`, date: d.docDate!, text: `${d.docType ? d.docType + ': ' : ''}${d.title || d.name}`, kind: 'doc' as const }));
    const fromEvents = (events ?? []).map((e) => ({
      key: e.id,
      date: e.date,
      text: e.description,
      kind: 'event' as const,
      source: e.sourceDocId ? byId.get(e.sourceDocId) : undefined,
    }));
    return [...fromDocs, ...fromEvents].sort((a, b) => a.date.localeCompare(b.date));
  }, [docs, events, byId]);

  if (error) return <p className="error" role="alert">{error}</p>;
  if (events === null) return <p className="muted">טוען ציר זמן…</p>;
  if (items.length === 0)
    return (
      <div className="card empty">
        <h2>אין עדיין אירועים בציר הזמן</h2>
        <p className="muted">אחרי העלאת מסמכים, המערכת מזהה בהם תאריכים ואירועים ומסדרת אותם כאן.</p>
      </div>
    );

  return (
    <ol className="timeline" aria-label="ציר זמן">
      {items.map((it) => (
        <li key={it.key} className={`tl-item tl-${it.kind}`}>
          <time dateTime={it.date}>{fmtDate(it.date)}</time>
          <div>
            <div>{it.text}</div>
            {'source' in it && it.source && (
              <div className="muted small">מתוך: {it.source.title || it.source.name}</div>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}
