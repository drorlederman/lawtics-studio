'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useAuth } from '@/lib/auth';
import { watchDocuments, type CaseDocument } from '@/lib/documents';
import { watchDrafts, type DraftDoc } from '@/lib/drafts';
import {
  EDIT_ERRORS,
  EDIT_STATUS,
  deleteEdit,
  downloadEdit,
  requestEdit,
  watchEdits,
  type EditDoc,
  type EditSource,
} from '@/lib/edits';
import { errorMessage, type CaseDoc } from '@/lib/types';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const isDocx = (d: CaseDocument) => d.contentType === DOCX || /\.docx$/i.test(d.name);
const key = (s: EditSource) => `${s.kind}:${s.id}`;

function parseKey(k: string): EditSource | null {
  const [kind, id] = k.split(':');
  return (kind === 'document' || kind === 'draft' || kind === 'edit') && id ? { kind, id } : null;
}

function NewEdit({ c, edits, initial, onDone }: { c: CaseDoc; edits: EditDoc[]; initial?: string; onDone: () => void }) {
  const { user } = useAuth();
  const [docs, setDocs] = useState<CaseDocument[]>([]);
  const [drafts, setDrafts] = useState<DraftDoc[]>([]);
  const [source, setSource] = useState(initial ?? '');
  const [instructions, setInstructions] = useState('');
  const [mode, setMode] = useState<'track' | 'direct'>('track');
  const [withComments, setWithComments] = useState(true);
  const [applyComments, setApplyComments] = useState(false);
  const [author, setAuthor] = useState(user?.displayName ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => watchDocuments(c.orgId, c.id, setDocs, () => undefined), [c.orgId, c.id]);
  useEffect(() => watchDrafts(c.orgId, c.id, setDrafts, () => undefined), [c.orgId, c.id]);

  const options = [
    ...docs.filter(isDocx).map((d) => ({ k: key({ kind: 'document', id: d.id }), label: d.title || d.name, group: 'מסמכי התיק' })),
    ...drafts.filter((d) => d.status === 'ready').map((d) => ({ k: key({ kind: 'draft', id: d.id }), label: d.draft?.title || d.docType, group: 'טיוטות' })),
    ...edits.filter((e) => e.status === 'ready').map((e) => ({ k: key({ kind: 'edit', id: e.id }), label: `עריכה של ${e.sourceName}`, group: 'עריכות קודמות' })),
  ];
  const groups = [...new Set(options.map((o) => o.group))];

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const src = parseKey(source);
    if (!src) return setError('יש לבחור מסמך לעריכה');
    setBusy(true);
    setError('');
    try {
      await requestEdit({ orgId: c.orgId, caseId: c.id, source: src, instructions: instructions.trim(), mode, withComments, applyComments, author: author.trim() });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={onSubmit}>
      <h2>עריכה של מסמך Word</h2>
      <label className="field">
        <span>המסמך לעריכה</span>
        <select value={source} onChange={(e) => setSource(e.target.value)} required>
          <option value="">בחירה…</option>
          {groups.map((g) => (
            <optgroup key={g} label={g}>
              {options
                .filter((o) => o.group === g)
                .map((o) => (
                  <option key={o.k} value={o.k}>
                    {o.label}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
        {options.length === 0 && <span className="muted small">אין בתיק קובצי Word (DOCX) או טיוטות מוכנות.</span>}
      </label>
      <label className="field">
        <span>מה לשנות</span>
        <textarea
          rows={5}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
          maxLength={5000}
          placeholder="למשל: לחדד את הטענה בסעיף 12, לאחד מונחים (המבקש/העורר), להוסיף סעיף על חלופת מעצר, ולתקן שגיאות כתיב. בלי הנחיות: הגהה כללית."
        />
      </label>
      <fieldset className="field">
        <legend>אופן הסימון</legend>
        <label className="check">
          <input type="radio" name="mode" checked={mode === 'track'} onChange={() => setMode('track')} />
          <span>מעקב שינויים (Track Changes): כל שינוי מסומן, ואפשר לקבל או לדחות אותו ב-Word</span>
        </label>
        <label className="check">
          <input type="radio" name="mode" checked={mode === 'direct'} onChange={() => setMode('direct')} />
          <span>שינוי ישיר: הקובץ מתקבל נקי, בלי סימונים</span>
        </label>
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={applyComments} onChange={(e) => setApplyComments(e.target.checked)} />
        <span>לבצע את ההערות שכתבתי בשולי הקובץ ב-Word (כל ההערות הפתוחות שבקובץ, גם של אחרים)</span>
      </label>
      <label className="check">
        <input type="checkbox" checked={withComments} onChange={(e) => setWithComments(e.target.checked)} />
        <span>להוסיף הערות בשוליים (שאלות, הסתייגויות והפניות לבדיקה)</span>
      </label>
      <label className="field">
        <span>שם המחבר שיופיע על השינויים וההערות</span>
        <input value={author} onChange={(e) => setAuthor(e.target.value)} maxLength={100} placeholder="למשל: עו״ד ישראלי" />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn" disabled={busy}>
          {busy ? 'שולח…' : 'עריכה'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onDone}>
          ביטול
        </button>
      </div>
      <p className="muted small">העריכה לוקחת בדרך כלל דקה עד שלוש דקות. העיצוב המקורי של הקובץ נשמר.</p>
    </form>
  );
}

function Changes({ e }: { e: EditDoc }) {
  return (
    <div className="card stack">
      {e.summary && <p>{e.summary}</p>}
      {e.instructions && <p className="muted small">ההנחיות: {e.instructions}</p>}
      {e.changes && e.changes.length > 0 && (
        <ol className="change-list">
          {e.changes.map((ch, i) => (
            <li key={i} className={ch.applied ? '' : 'change-failed'}>
              <div>
                {ch.find && <del>{ch.find}</del>} {ch.replace && <ins>{ch.replace}</ins>}
              </div>
              <div className="muted small">
                {ch.reason}
                {!ch.applied && ' · לא הוחל: הטקסט לא נמצא או שהעיצוב במקום הזה מורכב מדי. כדאי לתקן ידנית.'}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export function Editing({ c, initialSource }: { c: CaseDoc; initialSource?: string }) {
  const { user } = useAuth();
  const [edits, setEdits] = useState<EditDoc[] | null>(null);
  const [creating, setCreating] = useState(!!initialSource);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';

  useEffect(() => watchEdits(c.orgId, c.id, setEdits, (e) => setError(errorMessage(e))), [c.orgId, c.id]);
  const current = edits?.find((e) => e.id === open);

  return (
    <section className="stack">
      {error && <p className="error" role="alert">{error}</p>}
      {canEdit && !creating && (
        <div>
          <button className="btn" onClick={() => setCreating(true)}>
            עריכה חדשה
          </button>
        </div>
      )}
      {creating && <NewEdit c={c} edits={edits ?? []} initial={initialSource} onDone={() => setCreating(false)} />}
      {edits?.length === 0 && !creating && (
        <div className="card empty">
          <h2>אין עדיין עריכות בתיק</h2>
          <p className="muted">בוחרים קובץ Word מהתיק או טיוטה, כותבים מה לשנות, ומקבלים קובץ עם סימון שינויים והערות בשוליים.</p>
        </div>
      )}
      {edits && edits.length > 0 && (
        <ul className="doc-list">
          {edits.map((e) => (
            <li key={e.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{e.sourceName}</div>
                <div className="doc-meta">
                  <span className="doc-type">{e.mode === 'track' ? 'מעקב שינויים' : 'שינוי ישיר'}</span>
                  {e.createdAt && <span>{e.createdAt.toDate().toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}</span>}
                  <span className={`status status-${e.status === 'processing' || e.status === 'queued' ? 'processing' : e.status}`}>
                    {EDIT_STATUS[e.status]}
                  </span>
                  {e.status === 'ready' && (
                    <span>
                      {e.applied ?? 0} שינויים{e.comments ? ` · ${e.comments} הערות` : ''}
                      {e.handledComments ? ` · ${e.handledComments} הערות שלך בוצעו` : ''}
                      {e.failedCount ? ` · ${e.failedCount} לא הוחלו` : ''}
                    </span>
                  )}
                </div>
                {e.status === 'failed' && <p className="error-text small">{EDIT_ERRORS[e.processingError ?? 'failed'] ?? EDIT_ERRORS.failed}</p>}
                {e.status === 'failed' && e.processingErrorDetail && (
                  <details className="muted small">
                    <summary>פרטים טכניים</summary>
                    <code dir="ltr">{e.processingErrorDetail}</code>
                  </details>
                )}
              </div>
              <div className="doc-actions">
                {e.status === 'ready' && (
                  <>
                    <button className="btn btn-secondary btn-sm" onClick={() => setOpen(open === e.id ? null : e.id)}>
                      {open === e.id ? 'הסתרה' : 'השינויים'}
                    </button>
                    <button className="btn btn-sm" onClick={() => void downloadEdit(e).catch((err) => setError(errorMessage(err)))}>
                      הורדת Word
                    </button>
                  </>
                )}
                {(c.myRole === 'owner' || e.createdBy === user?.uid) && (
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => confirm('למחוק את העריכה?') && void deleteEdit(c.orgId, c.id, e.id).catch((err) => setError(errorMessage(err)))}
                  >
                    מחיקה
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {current && <Changes e={current} />}
    </section>
  );
}
