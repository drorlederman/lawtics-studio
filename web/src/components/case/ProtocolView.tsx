'use client';

import { useEffect, useMemo, useState } from 'react';
import { getBlob, ref } from 'firebase/storage';
import { firebase } from '@/lib/firebase';
import { recordAccess } from '@/lib/audit';
import type { CaseDocument } from '@/lib/documents';
import { errorMessage } from '@/lib/types';

interface Segment {
  page: number;
  line: number;
  lineEnd: number;
  speaker: string;
  kind: 'statement' | 'question' | 'answer' | 'decision';
  witness?: string;
  exam?: string;
  text: string;
}

const cite = (s: Segment) => `עמ' ${s.page} ש' ${s.line === s.lineEnd ? s.line : `${s.line}-${s.lineEnd}`}`;

/** תצוגת פרוטוקול מפוענח: סינון לפי דובר או עד, חיפוש, והעתקת ציטוט עם עמוד ושורה */
export function ProtocolView({ orgId, caseId, d }: { orgId: string; caseId: string; d: CaseDocument }) {
  const [segments, setSegments] = useState<Segment[] | null>(null);
  const [error, setError] = useState('');
  const [speaker, setSpeaker] = useState('');
  const [witness, setWitness] = useState('');
  const [q, setQ] = useState('');
  const [copied, setCopied] = useState<number | null>(null);
  const path = d.protocol?.path;

  useEffect(() => {
    if (!path) return;
    let alive = true;
    (async () => {
      await recordAccess(orgId, caseId, 'protocol.viewed', d.id);
      const blob = await getBlob(ref(firebase().storage, path));
      const data = JSON.parse(await blob.text()) as { segments: Segment[] };
      if (alive) setSegments(data.segments);
    })().catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [orgId, caseId, d.id, path]);

  const shown = useMemo(() => {
    const needle = q.trim();
    return (segments ?? [])
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => (!speaker || s.speaker === speaker) && (!witness || s.witness === witness) && (!needle || s.text.includes(needle)));
  }, [segments, speaker, witness, q]);

  const docLabel = d.docDate ? `לפרוטוקול מיום ${d.docDate.split('-').reverse().join('.')}` : 'לפרוטוקול';

  async function copy(s: Segment, i: number) {
    await navigator.clipboard.writeText(`"${s.text}" (${cite(s)} ${docLabel})`);
    setCopied(i);
    setTimeout(() => setCopied((c) => (c === i ? null : c)), 2000);
  }

  if (error) return <p className="error" role="alert">{error}</p>;
  if (!segments) return <p className="muted small">טוען פרוטוקול…</p>;

  const headerOf = (s: Segment) => [s.witness && `עדות: ${s.witness}`, s.exam].filter(Boolean).join(' · ');
  return (
    <div className="protocol">
      <div className="protocol-filters">
        <select aria-label="דובר" value={speaker} onChange={(e) => setSpeaker(e.target.value)}>
          <option value="">כל הדוברים</option>
          {d.protocol?.speakers.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name} ({s.count})
            </option>
          ))}
        </select>
        {(d.protocol?.witnesses.length ?? 0) > 0 && (
          <select aria-label="עדות" value={witness} onChange={(e) => setWitness(e.target.value)}>
            <option value="">כל העדויות</option>
            {d.protocol?.witnesses.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        )}
        <input type="search" placeholder="חיפוש בפרוטוקול" value={q} onChange={(e) => setQ(e.target.value)} aria-label="חיפוש בפרוטוקול" />
      </div>
      <p className="muted small">
        {shown.length} קטעים · {d.protocol?.printedPages ? 'מספרי עמודים לפי המספור בפרוטוקול' : 'מספרי עמודים לפי הקובץ'} ·{' '}
        {d.protocol?.lineNumbers === 'printed' ? 'שורות לפי המספור בשוליים' : 'שורות נספרו בכל עמוד, כדאי לוודא מול המקור'}
      </p>
      <ol className="protocol-list">
        {shown.map(({ s, i }, k) => {
          const header = headerOf(s);
          const showHeader = header && (k === 0 || header !== headerOf(shown[k - 1].s));
          return (
            <li key={i} className={`protocol-seg seg-${s.kind}`}>
              {showHeader && <div className="protocol-head">{header}</div>}
              <div className="protocol-row">
                <span className="protocol-cite">{cite(s)}</span>
                <span className="protocol-who">{s.kind === 'question' ? 'ש' : s.kind === 'answer' ? 'ת' : s.speaker}:</span>
                <span className="protocol-text">{s.text}</span>
                <button type="button" className="link-btn small" onClick={() => void copy(s, i).catch((e) => setError(errorMessage(e)))}>
                  {copied === i ? 'הועתק' : 'העתקת ציטוט'}
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
