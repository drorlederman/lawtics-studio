'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useAuth } from '@/lib/auth';
import { formatSize, watchDocuments, type CaseDocument } from '@/lib/documents';
import {
  MAX_ANNEXES,
  buildAnnexBooklet,
  deleteBooklet,
  downloadBooklet,
  watchBooklets,
  type AnnexNumbering,
  type Booklet,
} from '@/lib/booklets';
import { errorMessage, type CaseDoc } from '@/lib/types';

interface Row {
  docId: string;
  title: string;
}

const stripExt = (name: string) => name.replace(/\.[a-z0-9]{2,5}$/i, '');
const defaultTitle = (d: CaseDocument) => d.title || stripExt(d.name);
const fmtDate = (d?: string) => (d ? d.split('-').reverse().join('.') : '');

function NewBooklet({ c, docs, onDone }: { c: CaseDoc; docs: CaseDocument[]; onDone: (note: string) => void }) {
  const [title, setTitle] = useState(`נספחים ל${c.title}`.slice(0, 200));
  const [numbering, setNumbering] = useState<AnnexNumbering>('decimal');
  const [startNumber, setStartNumber] = useState(1);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const byId = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);
  const available = docs.filter((d) => !rows.some((r) => r.docId === d.id));

  const move = (i: number, delta: number) =>
    setRows((rs) => {
      const j = i + delta;
      if (j < 0 || j >= rs.length) return rs;
      const out = [...rs];
      [out[i], out[j]] = [out[j], out[i]];
      return out;
    });

  const sortByDate = () =>
    setRows((rs) => [...rs].sort((a, b) => (byId.get(a.docId)?.docDate ?? '9999').localeCompare(byId.get(b.docId)?.docDate ?? '9999')));

  const label = (i: number) => {
    const n = startNumber + i;
    if (numbering === 'decimal') return `נספח ${n}`;
    const ones = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'];
    const tens = ['', 'י', 'כ', 'ל', 'מ', 'נ', 'ס', 'ע', 'פ', 'צ'];
    const hundreds = ['', 'ק', 'ר', 'ש', 'ת', 'תק', 'תר', 'תש', 'תת', 'תתק'];
    const rest = n % 100;
    const h = hundreds[Math.floor(n / 100)] ?? '';
    return `נספח ${rest === 15 ? h + 'טו' : rest === 16 ? h + 'טז' : h + tens[Math.floor(rest / 10)] + ones[rest % 10]}`;
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await buildAnnexBooklet({
        orgId: c.orgId,
        caseId: c.id,
        title: title.trim(),
        numbering,
        startNumber,
        items: rows.map((r) => ({ docId: r.docId, title: r.title.trim() || defaultTitle(byId.get(r.docId)!) })),
      });
      onDone(
        res.fromText.length
          ? `החוברת מוכנה (${res.pageCount} עמודים). שימו לב: מ${res.fromText.map((t) => `"${t}"`).join(', ')} צורף הטקסט שחולץ ולא העמודים המקוריים.`
          : `החוברת מוכנה (${res.pageCount} עמודים).`,
      );
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={onSubmit}>
      <h2>חוברת נספחים חדשה</h2>
      <label className="field">
        <span>שם החוברת</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
      </label>
      <div className="row">
        <label className="field">
          <span>מספור</span>
          <select value={numbering} onChange={(e) => setNumbering(e.target.value as AnnexNumbering)}>
            <option value="decimal">נספח 1, 2, 3</option>
            <option value="hebrew">נספח א, ב, ג</option>
          </select>
        </label>
        <label className="field">
          <span>הנספח הראשון</span>
          <input
            type="number"
            min={1}
            max={500}
            value={startNumber}
            onChange={(e) => setStartNumber(Math.min(500, Math.max(1, Number(e.target.value) || 1)))}
          />
        </label>
      </div>

      <fieldset className="field">
        <legend>סדר הנספחים</legend>
        {rows.length === 0 && <p className="muted small">בחרו מסמכים מהרשימה למטה. אפשר לשנות את הסדר ואת השם שיופיע בתוכן העניינים.</p>}
        <ol className="annex-list">
          {rows.map((r, i) => {
            const d = byId.get(r.docId);
            return (
              <li key={r.docId} className="annex-row">
                <strong className="annex-label">{label(i)}</strong>
                <input
                  aria-label={`שם ${label(i)}`}
                  value={r.title}
                  maxLength={200}
                  onChange={(e) => setRows((rs) => rs.map((x) => (x.docId === r.docId ? { ...x, title: e.target.value } : x)))}
                />
                <span className="muted small annex-meta">
                  {[d?.docDate && fmtDate(d.docDate), d?.pageCount && `${d.pageCount} עמ'`].filter(Boolean).join(' · ')}
                </span>
                <span className="annex-actions">
                  <button type="button" className="btn btn-secondary btn-sm" aria-label="למעלה" disabled={i === 0} onClick={() => move(i, -1)}>
                    ↑
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" aria-label="למטה" disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                    ↓
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" aria-label="הסרה" onClick={() => setRows((rs) => rs.filter((x) => x.docId !== r.docId))}>
                    ✕
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
        {rows.length > 1 && (
          <div>
            <button type="button" className="link-btn" onClick={sortByDate}>
              סידור לפי תאריך המסמך
            </button>
          </div>
        )}
      </fieldset>

      <fieldset className="field">
        <legend>מסמכי התיק</legend>
        {available.length === 0 && <p className="muted small">{docs.length ? 'כל המסמכים נבחרו.' : 'אין עדיין מסמכים מעובדים בתיק.'}</p>}
        <div className="check-list">
          {available.map((d) => (
            <div key={d.id} className="annex-src">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={rows.length >= MAX_ANNEXES}
                onClick={() => setRows((rs) => [...rs, { docId: d.id, title: defaultTitle(d) }])}
              >
                הוספה
              </button>{' '}
              <span>{d.title || d.name}</span>
              <span className="muted small">
                {' '}
                · {[d.docType, fmtDate(d.docDate)].filter(Boolean).join(' · ') || d.name}
              </span>
            </div>
          ))}
        </div>
      </fieldset>

      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn" disabled={busy || rows.length === 0 || !title.trim()}>
          {busy ? 'מפיק חוברת…' : 'הפקת חוברת PDF'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => onDone('')} disabled={busy}>
          ביטול
        </button>
      </div>
      <p className="muted small">
        החוברת כוללת שער, תוכן עניינים, דף מפריד לכל נספח ומספור עמודים רץ. קובצי PDF ותמונות נכנסים כמו שהם; מסמכי Word נכנסים כטקסט.
      </p>
    </form>
  );
}

/** חוברות נספחים: הפקה מתוך מסמכי התיק, עם תוכן עניינים ומספור */
export function Booklets({ c }: { c: CaseDoc }) {
  const { user } = useAuth();
  const [booklets, setBooklets] = useState<Booklet[] | null>(null);
  const [docs, setDocs] = useState<CaseDocument[]>([]);
  const [creating, setCreating] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';

  useEffect(() => watchBooklets(c.orgId, c.id, setBooklets, (e) => setError(errorMessage(e))), [c.orgId, c.id]);
  useEffect(() => watchDocuments(c.orgId, c.id, setDocs, (e) => setError(errorMessage(e))), [c.orgId, c.id]);

  // רק הגרסה האחרונה של כל מסמך, ורק מסמכים שעובדו
  const ready = useMemo(() => {
    const latest = new Map<string, CaseDocument>();
    for (const d of docs) {
      const root = d.versionOf ?? d.id;
      const cur = latest.get(root);
      if (!cur || (d.version ?? 1) > (cur.version ?? 1)) latest.set(root, d);
    }
    return [...latest.values()].filter((d) => d.status === 'ready').sort((a, b) => (a.docDate ?? '9999').localeCompare(b.docDate ?? '9999'));
  }, [docs]);

  return (
    <section className="stack">
      {error && <p className="error" role="alert">{error}</p>}
      {note && <p className="notice" role="status">{note}</p>}
      {canEdit && !creating && (
        <div>
          <button className="btn" onClick={() => { setNote(''); setCreating(true); }}>
            חוברת נספחים חדשה
          </button>
        </div>
      )}
      {creating && (
        <NewBooklet
          c={c}
          docs={ready}
          onDone={(n) => {
            setNote(n);
            setCreating(false);
          }}
        />
      )}
      {booklets?.length === 0 && !creating && (
        <div className="card empty">
          <h2>אין עדיין חוברות נספחים</h2>
          <p className="muted">בוחרים מסמכים מהתיק, קובעים סדר ושמות, ומקבלים קובץ PDF אחד עם שער, תוכן עניינים ומספור עמודים.</p>
        </div>
      )}
      {booklets && booklets.length > 0 && (
        <ul className="doc-list">
          {booklets.map((b) => (
            <li key={b.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{b.title}</div>
                <div className="doc-meta">
                  <span>{b.items.length} נספחים</span>
                  <span>{b.pageCount} עמודים</span>
                  <span>{formatSize(b.sizeBytes)}</span>
                  {b.createdAt && <span>{b.createdAt.toDate().toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}</span>}
                </div>
                <details className="muted small">
                  <summary>תוכן עניינים</summary>
                  <ul>
                    {b.items.map((it) => (
                      <li key={it.docId}>
                        {it.label}: {it.title} (עמ&apos; {it.startPage}){it.fromText ? ' · צורף כטקסט' : ''}
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
              <div className="doc-actions">
                <button className="btn btn-sm" onClick={() => void downloadBooklet(c.orgId, c.id, b).catch((e) => setError(errorMessage(e)))}>
                  הורדת PDF
                </button>
                {(c.myRole === 'owner' || (canEdit && b.createdBy === user?.uid)) && (
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => confirm('למחוק את החוברת?') && void deleteBooklet(c.orgId, c.id, b.id).catch((e) => setError(errorMessage(e)))}
                  >
                    מחיקה
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
