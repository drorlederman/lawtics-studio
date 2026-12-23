'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useAuth } from '@/lib/auth';
import {
  ACCEPT,
  STATUS_LABELS,
  deleteDocument,
  docTypesFor,
  downloadDocument,
  formatSize,
  groupVersions,
  reprocessDocument,
  updateClassification,
  uploadDocument,
  watchDocuments,
  type CaseDocument,
} from '@/lib/documents';
import { ProtocolView } from './ProtocolView';
import { errorMessage, type CaseDoc } from '@/lib/types';
import { CaseSearch } from './CaseSearch';

interface Upload {
  key: string;
  name: string;
  pct: number;
  error?: string;
}

function fmtDate(d?: string) {
  if (!d) return '';
  const [y, m, day] = d.split('-');
  return y && m && day ? `${day}.${m}.${y}` : d;
}

function FileIcon({ type }: { type: string }) {
  const label = type.includes('pdf') ? 'PDF' : type.includes('word') || type.includes('msword') ? 'DOC' : type.startsWith('image/') ? 'IMG' : 'TXT';
  return (
    <span className={`file-icon file-${label.toLowerCase()}`} aria-hidden="true">
      {label}
    </span>
  );
}

function EditDialog({
  c,
  d,
  onClose,
  onSaved,
}: {
  c: CaseDoc;
  d: CaseDocument;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(d.title ?? '');
  const [docType, setDocType] = useState(d.docType ?? '');
  const [docDate, setDocDate] = useState(d.docDate ?? '');
  const [party, setParty] = useState(d.party ?? '');
  const [topics, setTopics] = useState((d.topics ?? []).join(', '));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await updateClassification(c.orgId, c.id, d.id, {
        title: title.trim(),
        docType,
        docDate,
        party: party.trim(),
        topics: topics
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 20),
      });
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="edit-doc-h">
      <form className="form" onSubmit={onSubmit}>
        <h2 id="edit-doc-h">סיווג המסמך</h2>
        <p className="muted file-name">{d.name}</p>
        <label className="field">
          <span>כותרת</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} placeholder="למשל: החלטה בבקשה לשחרור בערובה" />
        </label>
        <div className="row">
          <label className="field">
            <span>סוג מסמך</span>
            <select value={docType} onChange={(e) => setDocType(e.target.value)}>
              <option value="">לא מסווג</option>
              {docTypesFor(c.track).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>תאריך המסמך</span>
            <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} />
          </label>
        </div>
        <label className="field">
          <span>הוגש על ידי / צד</span>
          <input value={party} onChange={(e) => setParty(e.target.value)} maxLength={300} />
        </label>
        <label className="field">
          <span>נושאים (מופרדים בפסיק)</span>
          <input value={topics} onChange={(e) => setTopics(e.target.value)} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button className="btn" disabled={busy}>
            שמירה
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => ref.current?.close()}>
            ביטול
          </button>
        </div>
      </form>
    </dialog>
  );
}

const PROCESSING_ERRORS: Record<string, string> = {
  'classification-failed': 'הסיווג האוטומטי נכשל',
  'too-many-pages': 'המסמך ארוך מ-1,500 עמודים. פצלו אותו לפני ההעלאה.',
  budget: 'הגעתם לתקרת העלות החודשית שהוגדרה. מנהל המערכת יכול להגדיל אותה במסך "שימוש ועלויות".',
  'user-quota': 'מכסת הקבצים שהוקצתה לכם נוצלה. אפשר לפנות ל-info@lawtics.co.il',
  quota: 'הגעתם למכסת העיבוד היומית. אפשר לעבד שוב מחר.',
  'pdf-unreadable': 'קובץ ה-PDF פגום או מוגן. נסו לשמור אותו מחדש (הדפסה ל-PDF) ולהעלות גרסה חדשה.',
  'ocr-failed': 'סריקת הטקסט נכשלה. נסו "עיבוד חוזר".',
  'ocr-timeout': 'הקובץ ארוך מדי לסריקה אחת. פצלו אותו לכמה קבצים.',
  'service-busy': 'שירות הסריקה עמוס כרגע. נסו "עיבוד חוזר" בעוד כמה דקות.',
  'processing-failed': 'העיבוד נכשל. נסו "עיבוד חוזר".',
};

export function Documents({ c, onEdit }: { c: CaseDoc; onEdit?: (docId: string) => void }) {
  const { user } = useAuth();
  const [docs, setDocs] = useState<CaseDocument[] | null>(null);
  const [error, setError] = useState('');
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<CaseDocument | null>(null);
  const [typeFilter, setTypeFilter] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [protocolOpen, setProtocolOpen] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const versionInput = useRef<HTMLInputElement>(null);
  const versionTarget = useRef<{ root: string; next: number; from: CaseDocument } | null>(null);

  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';
  const canDelete = c.myRole === 'owner';
  // מעקב חי מעדכן את הרשימה; אין צורך בטעינה מחדש
  const reload = useCallback(() => {}, []);

  useEffect(
    () => watchDocuments(c.orgId, c.id, setDocs, (e) => setError(errorMessage(e))),
    [c.orgId, c.id],
  );

  const groups = useMemo(() => groupVersions(docs ?? []), [docs]);
  const usedTypes = useMemo(
    () => [...new Set(groups.map((g) => g.latest.docType).filter((t): t is string => !!t))],
    [groups],
  );
  const shown = groups.filter((g) => !typeFilter || (g.latest.docType ?? '__none') === typeFilter);

  async function uploadFiles(files: File[], ver?: { versionOf: string; version: number; inherit?: CaseDocument }) {
    if (!user || !files.length) return;
    const batch = files.map((f, i) => ({ key: `${Date.now()}-${i}`, name: f.name, pct: 0 }));
    setUploads((u) => [...u, ...batch]);
    await Promise.all(
      files.map(async (f, i) => {
        const key = batch[i].key;
        try {
          await uploadDocument(c.orgId, c.id, user.uid, f, (pct) =>
            setUploads((u) => u.map((x) => (x.key === key ? { ...x, pct } : x))),
          ver);
          setUploads((u) => u.filter((x) => x.key !== key));
        } catch (e) {
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: errorMessage(e) } : x)));
        }
      }),
    );
    reload();
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (canEdit) void uploadFiles([...e.dataTransfer.files]);
  }

  async function onDelete(d: CaseDocument) {
    if (!confirm(`למחוק את "${d.title || d.name}"? לא ניתן לשחזר.`)) return;
    try {
      await deleteDocument(c.orgId, c.id, d);
      reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function onReprocess(d: CaseDocument) {
    try {
      await reprocessDocument({ orgId: c.orgId, caseId: c.id, docId: d.id });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function onDownload(d: CaseDocument) {
    try {
      await downloadDocument(d);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  function startVersion(root: string, from: CaseDocument) {
    versionTarget.current = { root, next: (from.version ?? 1) + 1, from };
    versionInput.current?.click();
  }

  return (
    <section className="stack" aria-label="מסמכים">
      {canEdit && (
        <div
          className={`dropzone ${dragging ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4" />
          </svg>
          <div>
            <span className="only-hover">
              <strong>גררו לכאן קבצים</strong>
              <span className="muted"> או </span>
              <button type="button" className="link-btn" onClick={() => input.current?.click()}>
                בחרו מהמחשב
              </button>
            </span>
            <span className="only-touch dropzone-touch">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => input.current?.click()}>
                בחירת קבצים
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => camera.current?.click()}>
                צילום מסמך
              </button>
            </span>
            <p className="muted small">PDF, Word, תמונות וסריקות, עד 100MB לקובץ</p>
          </div>
          <input
            ref={input}
            type="file"
            multiple
            accept={ACCEPT}
            hidden
            onChange={(e) => {
              void uploadFiles([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          <input
            ref={camera}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            onChange={(e) => {
              void uploadFiles([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          <input
            ref={versionInput}
            type="file"
            accept={ACCEPT}
            hidden
            onChange={(e) => {
              const t = versionTarget.current;
              const f = e.target.files?.[0];
              if (t && f) void uploadFiles([f], { versionOf: t.root, version: t.next, inherit: t.from });
              e.target.value = '';
            }}
          />
        </div>
      )}

      {uploads.length > 0 && (
        <ul className="uploads" aria-live="polite">
          {uploads.map((u) => (
            <li key={u.key}>
              <span className="file-name">{u.name}</span>
              {u.error ? (
                <span className="error-text">{u.error}</span>
              ) : (
                <progress max={100} value={u.pct} aria-label={`העלאת ${u.name}`} />
              )}
            </li>
          ))}
        </ul>
      )}

      {error && <p className="error" role="alert">{error}</p>}

      {groups.length > 0 && (
        <CaseSearch
          c={c}
          onOpen={(id) => {
            setTypeFilter('');
            document.getElementById(`doc-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }}
        />
      )}

      {usedTypes.length > 0 && (
        <div className="chips" role="group" aria-label="סינון לפי סוג מסמך">
          <button className="chip" aria-pressed={!typeFilter} onClick={() => setTypeFilter('')}>
            הכל ({groups.length})
          </button>
          {usedTypes.map((t) => (
            <button key={t} className="chip" aria-pressed={typeFilter === t} onClick={() => setTypeFilter(t)}>
              {t}
            </button>
          ))}
          {groups.some((g) => !g.latest.docType) && (
            <button className="chip" aria-pressed={typeFilter === '__none'} onClick={() => setTypeFilter('__none')}>
              לא מסווג
            </button>
          )}
        </div>
      )}

      {docs === null && !error && <p className="muted">טוען מסמכים…</p>}
      {docs !== null && groups.length === 0 && (
        <div className="card empty">
          <span className="empty-icon" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M6 3h9l4 4v14H6z M14 3v5h5" />
            </svg>
          </span>
          <h2>אין עדיין מסמכים בתיק</h2>
          {canEdit && <p className="muted">העלו את כתבי הטענות, הפרוטוקולים וההחלטות כדי להתחיל.</p>}
        </div>
      )}

      {shown.length > 0 && (
        <ul className="doc-list">
          {shown.map(({ root, latest: d, older }) => (
            <li key={root} id={`doc-${d.id}`} className="doc-row">
              <FileIcon type={d.contentType} />
              <div className="doc-main">
                <div className="doc-title">
                  {d.title || d.name}
                  {(d.version ?? 1) > 1 && <span className="badge">גרסה {d.version}</span>}
                </div>
                <div className="doc-meta">
                  <span className={d.docType ? 'doc-type' : 'doc-type none'}>{d.docType || 'לא מסווג'}</span>
                  {d.docDate && <span>{fmtDate(d.docDate)}</span>}
                  {d.party && <span>{d.party}</span>}
                  <span>{formatSize(d.size)}</span>
                  {d.pageCount ? <span>{d.pageCount} עמ׳</span> : null}
                  <span className={`status status-${d.status}`} title={d.processingError ? (PROCESSING_ERRORS[d.processingError] ?? 'חילוץ הטקסט נכשל') : undefined}>
                    {STATUS_LABELS[d.status] ?? d.status}
                  </span>
                </div>
                {d.summary && <p className="doc-summary">{d.summary}</p>}
                {d.status === 'failed' && (
                  <>
                    <p className="error-text">{PROCESSING_ERRORS[d.processingError ?? ''] ?? PROCESSING_ERRORS['processing-failed']}</p>
                    {d.processingErrorDetail && (
                      <details className="muted small">
                        <summary>פרטים טכניים</summary>
                        <code dir="ltr">{d.processingErrorDetail}</code>
                      </details>
                    )}
                  </>
                )}
                {d.status === 'ready' && d.classificationError && (
                  <div className="muted small">
                    <p style={{ margin: 0 }}>
                      הטקסט של המסמך נקרא ואפשר להשתמש בו לניסוח ולחיפוש. מה שלא הצליח הוא הזיהוי האוטומטי של סוג
                      המסמך, הכותרת, התאריך, הצדדים והתקציר. אפשר למלא אותם ידנית בכפתור &quot;סיווג&quot;.
                    </p>
                    <details>
                      <summary>פרטים טכניים</summary>
                      <code dir="ltr">{d.classificationError}</code>
                    </details>
                  </div>
                )}
                {d.status === 'ready' && d.extraction?.note?.startsWith('missing-pages:') && (
                  <p className="muted small">
                    לא ניתן היה לסרוק את העמודים {d.extraction.note.slice('missing-pages:'.length)}. שאר המסמך עובד.
                  </p>
                )}
                {d.status === 'ready' && d.extraction?.method === 'none' && (
                  <p className="muted small">לא ניתן לחלץ טקסט מסוג קובץ זה. מומלץ להעלות PDF או DOCX.</p>
                )}
                {d.protocol && (
                  <p className="muted small" style={{ margin: 0 }}>
                    פרוטוקול מפוענח: {d.protocol.pages} עמודים, {d.protocol.segments} קטעים
                    {d.protocol.witnesses.length ? ` · עדים: ${d.protocol.witnesses.slice(0, 4).join(', ')}${d.protocol.witnesses.length > 4 ? '…' : ''}` : ''}
                  </p>
                )}
                {d.protocol && protocolOpen === d.id && <ProtocolView orgId={c.orgId} caseId={c.id} d={d} />}
                {d.topics && d.topics.length > 0 && (
                  <div className="doc-topics">
                    {d.topics.map((t) => (
                      <span key={t}>#{t}</span>
                    ))}
                  </div>
                )}
                {older.length > 0 && (
                  <>
                    <button className="link-btn small" onClick={() => setExpanded(expanded === root ? null : root)} aria-expanded={expanded === root}>
                      {expanded === root ? 'הסתרת גרסאות קודמות' : `${older.length} גרסאות קודמות`}
                    </button>
                    {expanded === root && (
                      <ul className="versions">
                        {older.map((o) => (
                          <li key={o.id}>
                            <span>
                              גרסה {o.version ?? 1} · {o.name}
                            </span>
                            <button className="link-btn small" onClick={() => void onDownload(o)}>
                              הורדה
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </div>
              <div className="doc-actions">
                <button className="btn btn-secondary btn-sm" onClick={() => void onDownload(d)}>
                  הורדה
                </button>
                {canEdit && (
                  <button className="btn btn-secondary btn-sm" onClick={() => setEditing(d)}>
                    סיווג
                  </button>
                )}
                {canEdit && onEdit && (d.contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(d.name)) && (
                  <button className="btn btn-secondary btn-sm" onClick={() => onEdit(d.id)}>
                    עריכה
                  </button>
                )}
                {d.protocol && (
                  <button className="btn btn-secondary btn-sm" aria-expanded={protocolOpen === d.id} onClick={() => setProtocolOpen(protocolOpen === d.id ? null : d.id)}>
                    {protocolOpen === d.id ? 'סגירת פרוטוקול' : 'פרוטוקול'}
                  </button>
                )}
                {canEdit && d.status === 'ready' && !d.protocol && d.docType === 'פרוטוקול' && (
                  <button
                    className="btn btn-secondary btn-sm"
                    title="סריקה מחדש של המסמך כדי לזהות דוברים, עמודים ושורות"
                    onClick={() => void onReprocess(d)}
                  >
                    פענוח פרוטוקול
                  </button>
                )}
                {canEdit && d.status === 'failed' && (
                  <button className="btn btn-secondary btn-sm" onClick={() => void onReprocess(d)}>
                    עיבוד חוזר
                  </button>
                )}
                {canEdit && (
                  <button className="btn btn-secondary btn-sm" onClick={() => startVersion(root, d)}>
                    גרסה חדשה
                  </button>
                )}
                {canDelete && (
                  <button className="btn btn-danger btn-sm" onClick={() => void onDelete(d)} aria-label={`מחיקת ${d.title || d.name}`}>
                    מחיקה
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {editing && (
        <EditDialog
          c={c}
          d={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </section>
  );
}
