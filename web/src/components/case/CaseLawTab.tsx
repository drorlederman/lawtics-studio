'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '@/lib/auth';
import { ACCEPT, downloadDocument, uploadDocument, watchDocuments, type CaseDocument } from '@/lib/documents';
import { addCaseLaw, deleteCaseLaw, setVerified, updateCaseLaw, watchCaseLaw, type CaseLaw } from '@/lib/drafts';
import { errorMessage, type CaseDoc } from '@/lib/types';

const KIND_LABELS: Record<CaseLaw['kind'], string> = { case: 'פסיקה', law: 'חקיקה', other: 'אחר' };
const NEVO_URL = 'https://www.nevo.co.il/';

/**
 * תיקיית הפסיקה של התיק: כל ההפניות שנמצאו בטיוטות או שנוספו ידנית.
 * עד שיהיה חיבור API לנבו, האימות ידני: מעתיקים את ההפניה, בודקים בנבו ומסמנים.
 */
export function CaseLawTab({ c }: { c: CaseDoc }) {
  const { user } = useAuth();
  const [items, setItems] = useState<CaseLaw[] | null>(null);
  const [docs, setDocs] = useState<CaseDocument[]>([]);
  const [error, setError] = useState('');
  const [citation, setCitation] = useState('');
  const [kind, setKind] = useState<CaseLaw['kind']>('case');
  const [attaching, setAttaching] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const target = useRef<string | null>(null);
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';

  useEffect(() => watchCaseLaw(c.orgId, c.id, setItems, (e) => setError(errorMessage(e))), [c.orgId, c.id]);
  useEffect(() => watchDocuments(c.orgId, c.id, setDocs, () => undefined), [c.orgId, c.id]);
  const byId = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);

  const run = (p: Promise<unknown>) => p.catch((e) => setError(errorMessage(e)));

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    if (!user || !citation.trim()) return;
    await run(addCaseLaw(c.orgId, c.id, user.uid, citation, kind));
    setCitation('');
  }

  async function onFile(f: File) {
    const id = target.current;
    if (!user || !id) return;
    setAttaching(id);
    try {
      const docId = await uploadDocument(c.orgId, c.id, user.uid, f, () => undefined);
      await updateCaseLaw(c.orgId, c.id, id, { docId });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setAttaching(null);
    }
  }

  async function copy(it: CaseLaw) {
    await navigator.clipboard.writeText(it.citation).catch(() => undefined);
    setCopied(it.id);
    setTimeout(() => setCopied((x) => (x === it.id ? null : x)), 1500);
  }

  const verifiedCount = items?.filter((i) => i.verified).length ?? 0;

  return (
    <section className="stack">
      <p className="muted">
        כל ההפניות לפסיקה ולחקיקה שנמצאו בטיוטות התיק. בדקו כל הפניה בנבו, סמנו &quot;אומת&quot; וצרפו את פסק הדין. הקובץ נשמר
        במסמכי התיק ונכלל בחיפוש.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {canEdit && (
        <form className="search-row" onSubmit={onAdd}>
          <select value={kind} onChange={(e) => setKind(e.target.value as CaseLaw['kind'])} aria-label="סוג">
            <option value="case">פסיקה</option>
            <option value="law">חקיקה</option>
            <option value="other">אחר</option>
          </select>
          <input value={citation} onChange={(e) => setCitation(e.target.value)} placeholder='הוספה ידנית, למשל ע"פ 1234/20 פלוני נ׳ מדינת ישראל' maxLength={500} />
          <button className="btn btn-secondary btn-sm" disabled={!citation.trim()}>
            הוספה
          </button>
        </form>
      )}
      {items === null && !error && <p className="muted">טוען…</p>}
      {items?.length === 0 && (
        <div className="card empty">
          <h2>אין עדיין הפניות בתיק</h2>
          <p className="muted">ההפניות יתווספו כאן אוטומטית אחרי ניסוח טיוטה.</p>
        </div>
      )}
      {items && items.length > 0 && (
        <>
          <p className="small">
            {verifiedCount} מתוך {items.length} אומתו
          </p>
          <ul className="doc-list">
            {items.map((it) => {
              const attached = it.docId ? byId.get(it.docId) : undefined;
              return (
                <li key={it.id} className={`doc-row ${it.verified ? 'verified' : ''}`}>
                  <div className="doc-main">
                    <div className="doc-title">{it.citation}</div>
                    <div className="doc-meta">
                      <span className="badge">{KIND_LABELS[it.kind]}</span>
                      <span>{it.source === 'draft' ? `נמצא ב-${it.draftIds?.length ?? 1} טיוטות` : 'נוסף ידנית'}</span>
                      {it.verified ? <span className="status status-ready">אומת</span> : <span className="status status-uploaded">לא אומת</span>}
                      {attached && (
                        <button className="link-btn small" onClick={() => void run(downloadDocument(attached))}>
                          {attached.title || attached.name}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="doc-actions">
                    <button className="btn btn-secondary btn-sm" onClick={() => void copy(it)}>
                      {copied === it.id ? 'הועתק' : 'העתקה'}
                    </button>
                    <a className="btn btn-secondary btn-sm" href={NEVO_URL} target="_blank" rel="noopener noreferrer">
                      בדיקה בנבו
                    </a>
                    {canEdit && (
                      <>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={!!it.verified}
                            onChange={(e) => user && void run(setVerified(c.orgId, c.id, it.id, user.uid, e.target.checked))}
                          />
                          <span>אומת</span>
                        </label>
                        <button
                          className="btn btn-secondary btn-sm"
                          disabled={attaching === it.id}
                          onClick={() => {
                            target.current = it.id;
                            file.current?.click();
                          }}
                        >
                          {attaching === it.id ? 'מעלה…' : attached ? 'החלפת קובץ' : 'צירוף פסק הדין'}
                        </button>
                        {(c.myRole === 'owner' || (it.source === 'manual' && it.createdBy === user?.uid)) && (
                          <button className="btn btn-danger btn-sm" onClick={() => confirm('להסיר את ההפניה?') && void run(deleteCaseLaw(c.orgId, c.id, it.id))}>
                            הסרה
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <input
        ref={file}
        type="file"
        hidden
        accept={ACCEPT}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void onFile(f);
          e.target.value = '';
        }}
      />
    </section>
  );
}
