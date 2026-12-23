'use client';

import { Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { doc, getDoc } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { ACCEPT, STATUS_LABELS, docTypesFor, formatSize } from '@/lib/documents';
import { firebase } from '@/lib/firebase';
import {
  SUBMISSION_LABELS,
  confirmGlobalSubmission,
  deleteExample,
  downloadExample,
  globalText,
  listGlobal,
  proposeGlobalExample,
  reviewGlobalSubmission,
  updateExample,
  uploadExample,
  watchExamples,
  watchSubmissions,
  withdrawGlobalSubmission,
  type Example,
  type GlobalExample,
  type Scope,
  type Submission,
} from '@/lib/library';
import { TRACK_LABELS, errorMessage, type Track } from '@/lib/types';

type Tab = 'personal' | 'org' | 'global' | 'review';
const TRACKS = Object.keys(TRACK_LABELS) as Track[];

function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className={`dialog ${wide ? 'dialog-wide' : ''}`} onClose={onClose} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

function TrackFilter({ value, onChange }: { value: Track | ''; onChange: (t: Track | '') => void }) {
  return (
    <div className="chips" role="group" aria-label="סינון לפי נתיב">
      <button className="chip" aria-pressed={!value} onClick={() => onChange('')}>
        כל הנתיבים
      </button>
      {TRACKS.map((t) => (
        <button key={t} className="chip" aria-pressed={value === t} onClick={() => onChange(t)}>
          {TRACK_LABELS[t]}
        </button>
      ))}
    </div>
  );
}

/** בדיקת הטקסט המושחר ואישור לפני שליחה למנהל המערכת */
function ReviewRedaction({ id, onClose }: { id: string; onClose: () => void }) {
  const [sub, setSub] = useState<Submission | null>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getDoc(doc(firebase().db, 'globalSubmissions', id))
      .then((s) => {
        const d = { id: s.id, ...(s.data() as Omit<Submission, 'id'>) };
        setSub(d);
        setText(d.redactedText);
        setTitle(d.title);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [id]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await confirmGlobalSubmission({ id, title: title.trim(), text });
      onClose();
    } catch (err) {
      const leaks = (err as { details?: { leaks?: string[] } }).details?.leaks;
      setError(errorMessage(err) + (leaks?.length ? ` (${leaks.join(', ')})` : ''));
      setBusy(false);
    }
  }

  async function onWithdraw() {
    setBusy(true);
    try {
      await withdrawGlobalSubmission({ id });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Modal title="בדיקת ההשחרה לפני פרסום" onClose={onClose} wide>
      {!sub && !error && <p className="muted">טוען…</p>}
      {sub && (
        <form className="form" onSubmit={onSubmit}>
          <p className="muted small">
            המערכת השחירה {sub.redactions ?? 0} פרטים מזהים. קראו את הטקסט, השחירו ידנית כל פרט שנשאר (שם, כתובת, מספר תיק),
            ורק אז שלחו. הדוגמה תתפרסם לכל המשתמשים אחרי אישור של מנהל מערכת, בלי שמכם.
          </p>
          <label className="field">
            <span>כותרת</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} required />
          </label>
          {sub.topics && sub.topics.length > 0 && (
            <p className="muted small">נושאים שיפורסמו: {sub.topics.join(', ')}</p>
          )}
          <label className="field">
            <span>הטקסט שיפורסם</span>
            <textarea className="redacted" value={text} onChange={(e) => setText(e.target.value)} rows={16} dir="rtl" />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button className="btn" disabled={busy || sub.status !== 'awaiting-user'}>
              אישור ושליחה לפרסום
            </button>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              סגירה
            </button>
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void onWithdraw()}>
              ביטול ההצעה
            </button>
          </div>
        </form>
      )}
      {error && !sub && <p className="error">{error}</p>}
    </Modal>
  );
}

function EditExample({ scope, ex, onClose }: { scope: Scope; ex: Example; onClose: () => void }) {
  const [title, setTitle] = useState(ex.title ?? '');
  const [track, setTrack] = useState<Track>(ex.track);
  const [docType, setDocType] = useState(ex.docType ?? '');
  const [topics, setTopics] = useState((ex.topics ?? []).join(', '));
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    try {
      await updateExample(scope, ex.id, {
        title: title.trim(),
        track,
        docType,
        topics: topics.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 20),
      });
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <Modal title="סיווג הדוגמה" onClose={onClose}>
      <form className="form" onSubmit={onSubmit}>
        <label className="field">
          <span>כותרת</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} />
        </label>
        <div className="row">
          <label className="field">
            <span>נתיב</span>
            <select value={track} onChange={(e) => setTrack(e.target.value as Track)}>
              {TRACKS.map((t) => (
                <option key={t} value={t}>
                  {TRACK_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>סוג מסמך</span>
            <select value={docType} onChange={(e) => setDocType(e.target.value)}>
              <option value="">לא מסווג</option>
              {docTypesFor(track).map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
        </div>
        <label className="field">
          <span>נושאים (מופרדים בפסיק)</span>
          <input value={topics} onChange={(e) => setTopics(e.target.value)} />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button className="btn">שמירה</button>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            ביטול
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ScopeLibrary({ scope, canUpload, canManage }: { scope: Scope; canUpload: boolean; canManage: (e: Example) => boolean }) {
  const { user } = useAuth();
  const [items, setItems] = useState<Example[] | null>(null);
  const [error, setError] = useState('');
  const [track, setTrack] = useState<Track>('private');
  const [filter, setFilter] = useState<Track | ''>('');
  const [uploads, setUploads] = useState<{ key: string; name: string; pct: number; error?: string }[]>([]);
  const [editing, setEditing] = useState<Example | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [proposing, setProposing] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const scopeKey = scope.kind === 'personal' ? scope.uid : scope.orgId;

  useEffect(() => watchExamples(scope, setItems, (e) => setError(errorMessage(e))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scope.kind, scopeKey]);

  async function onFiles(files: File[]) {
    if (!user) return;
    const batch = files.map((f, i) => ({ key: `${Date.now()}-${i}`, name: f.name, pct: 0 }));
    setUploads((u) => [...u, ...batch]);
    await Promise.all(
      files.map(async (f, i) => {
        const key = batch[i].key;
        try {
          await uploadExample(scope, user.uid, f, track, (pct) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, pct } : x))));
          setUploads((u) => u.filter((x) => x.key !== key));
        } catch (e) {
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: errorMessage(e) } : x)));
        }
      }),
    );
  }

  async function onPropose(ex: Example) {
    setProposing(ex.id);
    setError('');
    try {
      const res = await proposeGlobalExample({
        kind: scope.kind,
        orgId: scope.kind === 'org' ? scope.orgId : null,
        exampleId: ex.id,
      });
      setReviewing(res.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setProposing(null);
    }
  }

  async function onDelete(ex: Example) {
    if (!confirm(`למחוק את "${ex.title || ex.name}" מהספרייה?`)) return;
    try {
      await deleteExample(scope, ex.id);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const shown = (items ?? []).filter((e) => !filter || e.track === filter);

  return (
    <section className="stack">
      {canUpload && (
        <div className="card upload-bar">
          <label className="field">
            <span>נתיב</span>
            <select value={track} onChange={(e) => setTrack(e.target.value as Track)}>
              {TRACKS.map((t) => (
                <option key={t} value={t}>
                  {TRACK_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          <button className="btn" onClick={() => input.current?.click()}>
            הוספת דוגמאות
          </button>
          <span className="muted small">המערכת מזהה אוטומטית סוג מסמך, תחום ונושאים.</span>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(e) => {
              void onFiles([...(e.target.files ?? [])]);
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
              {u.error ? <span className="error-text">{u.error}</span> : <progress max={100} value={u.pct} />}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {items && items.length > 0 && <TrackFilter value={filter} onChange={setFilter} />}
      {items === null && !error && <p className="muted">טוען…</p>}
      {items !== null && items.length === 0 && (
        <div className="card empty">
          <h2>הספרייה ריקה</h2>
          <p className="muted">
            {scope.kind === 'personal'
              ? 'הוסיפו מסמכים טובים שכתבתם. הם ישמשו כדוגמה למבנה ולסגנון בכל ניסוח.'
              : 'דוגמאות שמשותפות לכל חברי הארגון, למשל כתבי טענות וחוות דעת לדוגמה.'}
          </p>
        </div>
      )}
      {shown.length > 0 && (
        <ul className="doc-list">
          {shown.map((ex) => (
            <li key={ex.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{ex.title || ex.name}</div>
                <div className="doc-meta">
                  <span className="badge">{TRACK_LABELS[ex.track]}</span>
                  <span className={ex.docType ? 'doc-type' : 'doc-type none'}>{ex.docType || 'לא מסווג'}</span>
                  {ex.field && <span>{ex.field}</span>}
                  <span>{formatSize(ex.size)}</span>
                  <span className={`status status-${ex.status}`}>{STATUS_LABELS[ex.status] ?? ex.status}</span>
                </div>
                {ex.summary && <p className="doc-summary">{ex.summary}</p>}
              </div>
              <div className="doc-actions">
                <button className="btn btn-secondary btn-sm" onClick={() => void downloadExample(ex).catch((e) => setError(errorMessage(e)))}>
                  הורדה
                </button>
                {canManage(ex) && (
                  <>
                    <button className="btn btn-secondary btn-sm" onClick={() => setEditing(ex)}>
                      סיווג
                    </button>
                    {ex.status === 'ready' && (
                      <button className="btn btn-secondary btn-sm" disabled={proposing === ex.id} onClick={() => void onPropose(ex)}>
                        {proposing === ex.id ? 'משחיר…' : 'תרומה לספרייה הכללית'}
                      </button>
                    )}
                    <button className="btn btn-danger btn-sm" onClick={() => void onDelete(ex)}>
                      מחיקה
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && <EditExample scope={scope} ex={editing} onClose={() => setEditing(null)} />}
      {reviewing && <ReviewRedaction id={reviewing} onClose={() => setReviewing(null)} />}
    </section>
  );
}

function GlobalLibrary() {
  const { user } = useAuth();
  const [items, setItems] = useState<GlobalExample[] | null>(null);
  const [mine, setMine] = useState<Submission[]>([]);
  const [filter, setFilter] = useState<Track | ''>('');
  const [open, setOpen] = useState<{ title: string; text: string } | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    listGlobal()
      .then(setItems)
      .catch((e) => setError((e as { code?: string }).code === 'permission-denied' ? 'הספרייה הכללית נפתחת אחרי תקופת הניסיון.' : errorMessage(e)));
  }, []);
  useEffect(() => {
    if (!user) return;
    return watchSubmissions({ submitterUid: user.uid }, setMine, (e) => setError(errorMessage(e)));
  }, [user]);

  async function show(g: GlobalExample) {
    try {
      setOpen({ title: g.title, text: await globalText(g.id) });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const shown = (items ?? []).filter((g) => !filter || g.track === filter);

  return (
    <section className="stack">
      <p className="muted">
        דוגמאות שמשתמשים תרמו לכולם. כל דוגמה עברה השחרה של פרטים מזהים, בדיקה של התורם ואישור של מנהל מערכת. כדי לתרום,
        בחרו דוגמה בספרייה האישית או הארגונית ולחצו &quot;תרומה לספרייה הכללית&quot;.
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {mine.length > 0 && (
        <div className="card">
          <h3>ההצעות שלי</h3>
          <ul className="plain-list">
            {mine.map((s) => (
              <li key={s.id}>
                <span>{s.title}</span>
                <span className={`status sub-${s.status}`}>{SUBMISSION_LABELS[s.status]}</span>
                {s.status === 'awaiting-user' && (
                  <button className="link-btn small" onClick={() => setReviewing(s.id)}>
                    בדיקה ושליחה
                  </button>
                )}
                {s.status === 'rejected' && s.reviewNote && <span className="muted small">{s.reviewNote}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {items && items.length > 0 && <TrackFilter value={filter} onChange={setFilter} />}
      {items === null && !error && <p className="muted">טוען…</p>}
      {items?.length === 0 && (
        <div className="card empty">
          <h2>עדיין אין דוגמאות בספרייה הכללית</h2>
        </div>
      )}
      {shown.length > 0 && (
        <ul className="doc-list">
          {shown.map((g) => (
            <li key={g.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{g.title}</div>
                <div className="doc-meta">
                  <span className="badge">{TRACK_LABELS[g.track]}</span>
                  <span className="doc-type">{g.docType}</span>
                  {g.field && <span>{g.field}</span>}
                  {g.topics?.slice(0, 4).map((t) => <span key={t}>#{t}</span>)}
                </div>
              </div>
              <div className="doc-actions">
                <button className="btn btn-secondary btn-sm" onClick={() => void show(g)}>
                  קריאה
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <Modal title={open.title} onClose={() => setOpen(null)} wide>
          <pre className="example-text">{open.text}</pre>
          <div className="dialog-actions">
            <button className="btn btn-secondary" onClick={() => setOpen(null)}>
              סגירה
            </button>
          </div>
        </Modal>
      )}
      {reviewing && <ReviewRedaction id={reviewing} onClose={() => setReviewing(null)} />}
    </section>
  );
}

/** תור אישור למנהלי מערכת */
function ReviewQueue() {
  const [items, setItems] = useState<Submission[] | null>(null);
  const [open, setOpen] = useState<Submission | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => watchSubmissions({ pending: true }, setItems, (e) => setError(errorMessage(e))), []);

  async function decide(approve: boolean) {
    if (!open) return;
    setBusy(true);
    try {
      await reviewGlobalSubmission({ id: open.id, approve, note: note.trim() || null });
      setOpen(null);
      setNote('');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="stack">
      {error && <p className="error" role="alert">{error}</p>}
      {items?.length === 0 && <p className="muted">אין הצעות שממתינות לאישור.</p>}
      {items && items.length > 0 && (
        <ul className="doc-list">
          {items.map((s) => (
            <li key={s.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{s.title}</div>
                <div className="doc-meta">
                  <span className="badge">{TRACK_LABELS[s.track]}</span>
                  <span className="doc-type">{s.docType}</span>
                  <span>{s.redactions ?? 0} השחרות אוטומטיות</span>
                </div>
              </div>
              <div className="doc-actions">
                <button className="btn btn-secondary btn-sm" onClick={() => setOpen(s)}>
                  בדיקה
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <Modal title={open.title} onClose={() => setOpen(null)} wide>
          <p className="muted small">בדקו שאין בטקסט שמות, כתובות, מספרי זהות, טלפונים או מספרי תיקים.</p>
          <pre className="example-text">{open.redactedText}</pre>
          <label className="field">
            <span>הערה לתורם (בדחייה)</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </label>
          <div className="dialog-actions">
            <button className="btn" disabled={busy} onClick={() => void decide(true)}>
              אישור ופרסום
            </button>
            <button className="btn btn-danger" disabled={busy} onClick={() => void decide(false)}>
              דחייה
            </button>
            <button className="btn btn-secondary" onClick={() => setOpen(null)}>
              סגירה
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}

function Library() {
  const { user, currentOrg, platformAdmin } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const tabs = useMemo(
    () => [
      { id: 'personal' as Tab, label: 'הספרייה שלי' },
      ...(currentOrg ? [{ id: 'org' as Tab, label: 'ספריית הארגון' }] : []),
      { id: 'global' as Tab, label: 'ספרייה כללית' },
      ...(platformAdmin ? [{ id: 'review' as Tab, label: 'ממתינות לאישור' }] : []),
    ],
    [currentOrg, platformAdmin],
  );
  const p = params.get('tab') as Tab | null;
  const tab: Tab = tabs.some((t) => t.id === p) ? (p as Tab) : 'personal';
  if (!user) return null;

  return (
    <div className="stack">
      <header>
        <h1>ספריית דוגמאות</h1>
        <p className="muted">מסמכים לדוגמה שסוכן הניסוח לומד מהם מבנה, סגנון ועיצוב.</p>
      </header>
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" className="tab" aria-selected={tab === t.id} onClick={() => router.replace(`/library?tab=${t.id}`)}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === 'personal' && <ScopeLibrary scope={{ kind: 'personal', uid: user.uid }} canUpload canManage={() => true} />}
        {tab === 'org' && currentOrg && (
          <ScopeLibrary
            scope={{ kind: 'org', orgId: currentOrg.orgId }}
            canUpload={currentOrg.role !== 'viewer'}
            canManage={(e) => e.authorUid === user.uid || currentOrg.role === 'admin'}
          />
        )}
        {tab === 'global' && <GlobalLibrary />}
        {tab === 'review' && platformAdmin && <ReviewQueue />}
      </div>
    </div>
  );
}

export default function LibraryPage() {
  return (
    <AppShell>
      <Suspense>
        <Library />
      </Suspense>
    </AppShell>
  );
}
