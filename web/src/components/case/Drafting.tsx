'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useAuth } from '@/lib/auth';
import { recordAccess } from '@/lib/audit';
import { ACCEPT, uploadDocument, watchDocuments, type CaseDocument } from '@/lib/documents';
import {
  DRAFT_ERRORS,
  DRAFT_STATUS,
  deleteDraft,
  downloadDraft,
  requestDraft,
  suggestDocType,
  watchDrafts,
  type DraftBody,
  type DraftDoc,
  type ExampleRef,
} from '@/lib/drafts';
import { listGlobal, watchExamples, type Example, type GlobalExample } from '@/lib/library';
import { errorMessage, type CaseDoc } from '@/lib/types';

/** תצוגה מקדימה של הטיוטה, בפריסה דומה לקובץ ה-Word */
function Preview({ d }: { d: DraftBody }) {
  let n = 0;
  const side = (ps: DraftBody['caption']['sideA']) =>
    ps.map((p, i) => (
      <div key={i} className="paper-party">
        <span>{p.label}: </span>
        <strong>{p.name}</strong>
        {p.details.map((l, j) => (
          <div key={j}>{l}</div>
        ))}
      </div>
    ));
  return (
    <article className="paper" dir="rtl">
      <p className="paper-court">
        <strong>{[d.caption.court, d.caption.caseNumber].filter(Boolean).join('    ')}</strong>
      </p>
      {d.caption.extraLines.map((l, i) => (
        <p key={i} className="paper-line">{l}</p>
      ))}
      {side(d.caption.sideA)}
      {d.caption.sideB.length > 0 && <p className="paper-versus">- נ ג ד -</p>}
      {side(d.caption.sideB)}
      <h2 className="paper-title">{d.title}</h2>
      {d.intro.map((p, i) => (
        <p key={i}>{p}</p>
      ))}
      {d.sections.map((s, i) => (
        <section key={i}>
          {s.heading && <h3>{s.heading}</h3>}
          {s.paragraphs.map((p, j) => (
            <p key={j} className="paper-num">
              <span>{++n}.</span> {p}
            </p>
          ))}
        </section>
      ))}
      <div className="paper-sign">
        <strong>{d.signature.name}</strong>
        {d.signature.title && `, ${d.signature.title}`}
        <div>{d.signature.role}</div>
      </div>
    </article>
  );
}

function NewDraft({ c, onDone }: { c: CaseDoc; onDone: () => void }) {
  const { user, currentOrg } = useAuth();
  const [docs, setDocs] = useState<CaseDocument[]>([]);
  const [personal, setPersonal] = useState<Example[]>([]);
  const [org, setOrg] = useState<Example[]>([]);
  const [global, setGlobal] = useState<GlobalExample[]>([]);
  // סוג המסמך מזוהה אוטומטית מהתיאור, עד שהמשתמש משנה אותו בעצמו
  const [docType, setDocType] = useState('');
  const [category, setCategory] = useState('');
  const [manual, setManual] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<'' | 'sure' | 'unsure' | 'error'>('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const seq = useRef(0);
  const [sources, setSources] = useState<string[]>([]);
  const [examples, setExamples] = useState<ExampleRef[]>([]);
  const [instructions, setInstructions] = useState('');
  const [useStyle, setUseStyle] = useState(true);
  const [targetId, setTargetId] = useState('');
  const [uploading, setUploading] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => watchDocuments(c.orgId, c.id, setDocs, () => undefined), [c.orgId, c.id]);
  useEffect(() => (user ? watchExamples({ kind: 'personal', uid: user.uid }, setPersonal, () => undefined) : undefined), [user]);
  useEffect(
    () => (currentOrg ? watchExamples({ kind: 'org', orgId: c.orgId }, setOrg, () => undefined) : undefined),
    [currentOrg, c.orgId],
  );
  useEffect(() => {
    listGlobal().then(setGlobal).catch(() => undefined);
  }, []);

  // מסמכים שאפשר להתבסס עליהם: מוכנים עם טקסט, ומסמכים שצורפו מהטופס הזה ועדיין בעיבוד
  const usable = (d: CaseDocument) => d.status === 'ready' && d.extraction?.method !== 'none';
  const listed = docs.filter((d) => usable(d) || sources.includes(d.id));
  const pending = docs.filter((d) => sources.includes(d.id) && !usable(d));
  const pendingFailed = pending.some((d) => d.status === 'failed' || (d.status === 'ready' && d.extraction?.method === 'none'));

  async function attach(files: FileList | null) {
    if (!files?.length || !user) return;
    setError('');
    for (const f of Array.from(files).slice(0, 5)) {
      setUploading(f.name);
      try {
        const id = await uploadDocument(c.orgId, c.id, user.uid, f, () => undefined);
        // המסמך נשמר בתיק ומסומן אוטומטית כבסיס לטיוטה
        setSources((s) => (s.includes(id) || s.length >= 30 ? s : [...s, id]));
        setTargetId((t) => t || id);
      } catch (err) {
        setError(errorMessage(err));
      }
    }
    setUploading('');
  }
  useEffect(() => () => clearTimeout(timer.current), []);

  function detect(text: string, force = false) {
    clearTimeout(timer.current);
    if (manual && !force) return;
    if (text.trim().length < 15) {
      seq.current++;
      setDocType('');
      setCategory('');
      setDetected('');
      return;
    }
    timer.current = setTimeout(() => {
      const mine = ++seq.current;
      setDetecting(true);
      suggestDocType({ orgId: c.orgId, caseId: c.id, text: text.trim() })
        .then((r) => {
          if (mine !== seq.current) return;
          setDocType(r.docType);
          setCategory(r.category);
          setDetected(r.confident ? 'sure' : 'unsure');
        })
        .catch(() => mine === seq.current && setDetected('error'))
        .finally(() => mine === seq.current && setDetecting(false));
    }, force ? 0 : 1200);
  }

  const exampleOptions = useMemo(() => {
    const match = (type?: string) => !!type && (type === docType || type === category);
    const ok = (t: string, type?: string) => t === c.track || match(type);
    return [
      ...personal.filter((e) => e.status === 'ready' && ok(e.track, e.docType)).map((e) => ({ ref: { kind: 'personal' as const, id: e.id }, label: e.title || e.name, where: 'שלי', type: e.docType })),
      ...org.filter((e) => e.status === 'ready' && ok(e.track, e.docType)).map((e) => ({ ref: { kind: 'org' as const, id: e.id }, label: e.title || e.name, where: 'הארגון', type: e.docType })),
      ...global.filter((g) => ok(g.track, g.docType)).map((g) => ({ ref: { kind: 'global' as const, id: g.id }, label: g.title, where: 'כללית', type: g.docType })),
    ].sort((a, b) => Number(match(b.type)) - Number(match(a.type)));
  }, [personal, org, global, c.track, docType, category]);

  const toggle = <T,>(list: T[], item: T, eq: (a: T, b: T) => boolean, max: number) =>
    list.some((x) => eq(x, item)) ? list.filter((x) => !eq(x, item)) : list.length < max ? [...list, item] : list;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await requestDraft({ orgId: c.orgId, caseId: c.id, docType: docType.trim(), sourceDocIds: sources, ...(targetId && sources.includes(targetId) ? { targetDocId: targetId } : {}), examples, instructions: instructions.trim(), useStyle });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={onSubmit}>
      <h2>טיוטה חדשה</h2>
      <label className="field">
        <span>מה צריך לנסח?</span>
        <textarea
          rows={5}
          value={instructions}
          onChange={(e) => {
            setInstructions(e.target.value);
            detect(e.target.value);
          }}
          maxLength={5000}
          placeholder="למשל: הודעת ערר על החלטת השחרור מיום ... להדגיש את המסוכנות ואת הפגיעה בעדים"
        />
      </label>
      <div className="field">
        <span>סוג המסמך</span>
        {manual ? (
          <input
            aria-label="סוג המסמך"
            value={docType}
            onChange={(e) => {
              setDocType(e.target.value);
              setCategory('');
            }}
            maxLength={100}
            autoFocus
          />
        ) : (
          <div className={`detected-type ${docType ? '' : 'empty'}`} aria-live="polite">
            {detecting
              ? 'מזהה מהתיאור…'
              : docType ||
                (detected === 'error'
                  ? 'לא הצלחתי לזהות כרגע. הסוג ייקבע בזמן הניסוח.'
                  : instructions.trim().length >= 15
                    ? 'לא זוהה. פרטו בתיאור איזה מסמך צריך.'
                    : 'ייקבע אוטומטית לפי התיאור')}
          </div>
        )}
        <span className="muted small">
          {manual ? (
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setManual(false);
                detect(instructions, true);
              }}
            >
              חזרה לזיהוי אוטומטי
            </button>
          ) : (
            <>
              {detected === 'unsure' && docType && 'הזיהוי לא ודאי. '}
              <button type="button" className="link-btn" onClick={() => setManual(true)}>
                תיקון ידני
              </button>
            </>
          )}
        </span>
      </div>
      <fieldset className="field">
        <legend>מסמכים שהטיוטה תתבסס עליהם</legend>
        {listed.length === 0 && !uploading && <p className="muted small">אין עדיין מסמכים מעובדים בתיק. אפשר לצרף מסמך כאן.</p>}
        <div className="check-list">
          {listed.map((d) => {
            const on = sources.includes(d.id);
            return (
              <div key={d.id} className="source-row">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => {
                      setSources((s) => toggle(s, d.id, (a, b) => a === b, 30));
                      if (on && targetId === d.id) setTargetId('');
                    }}
                  />
                  <span>{d.title || d.name}</span>
                  {d.docType && <span className="muted small"> · {d.docType}</span>}
                  {!usable(d) && (
                    <span className={d.status === 'failed' ? 'error-text' : 'muted small'}>
                      {' '}
                      · {d.status === 'failed' || d.status === 'ready' ? 'לא ניתן לקרוא את המסמך' : 'בעיבוד…'}
                    </span>
                  )}
                </label>
                {on && (
                  <label className="check target-pick">
                    <input type="radio" name="target-doc" checked={targetId === d.id} onChange={() => setTargetId(d.id)} />
                    <span className="small">המסמך שעליו מערערים / מגיבים</span>
                  </label>
                )}
              </div>
            );
          })}
        </div>
        <div className="row">
          <button type="button" className="btn btn-secondary btn-sm" disabled={!!uploading} onClick={() => fileInput.current?.click()}>
            {uploading ? `מעלה את ${uploading}…` : 'צירוף מסמך'}
          </button>
          {targetId && (
            <button type="button" className="link-btn small" onClick={() => setTargetId('')}>
              ביטול סימון המסמך המרכזי
            </button>
          )}
          <input
            ref={fileInput}
            type="file"
            accept={ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              void attach(e.target.files);
              e.target.value = '';
            }}
          />
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          מסמך שמצורף כאן נשמר גם בתיק, בלשונית המסמכים.
        </p>
      </fieldset>
      <fieldset className="field">
        <legend>דוגמאות (עד 5)</legend>
        {exampleOptions.length === 0 && <p className="muted small">אין דוגמאות מתאימות בספריות. הניסוח יישען על תבנית ברירת המחדל.</p>}
        <div className="check-list">
          {exampleOptions.map((o) => (
            <label key={`${o.ref.kind}-${o.ref.id}`} className="check">
              <input
                type="checkbox"
                checked={examples.some((x) => x.kind === o.ref.kind && x.id === o.ref.id)}
                onChange={() => setExamples((s) => toggle(s, o.ref, (a, b) => a.kind === b.kind && a.id === b.id, 5))}
              />
              <span>{o.label}</span>
              <span className="muted small"> · {o.where}{o.type ? ` · ${o.type}` : ''}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={useStyle} onChange={(e) => setUseStyle(e.target.checked)} />
        <span>לכתוב בסגנון שלי (לפי הפרופיל בעמוד &quot;סגנון הכתיבה שלי&quot;, אם נבנה)</span>
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn" disabled={busy || !!uploading || pending.length > 0 || (!docType.trim() && instructions.trim().length < 10)}>
          {busy ? 'שולח…' : 'ניסוח טיוטה'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onDone}>
          ביטול
        </button>
      </div>
      {pending.length > 0 && (
        <p className={pendingFailed ? 'error-text' : 'muted small'} role="status">
          {pendingFailed
            ? 'אחד המסמכים שצורפו לא נקרא. בטלו את הסימון שלו או נסו "עיבוד חוזר" בלשונית המסמכים.'
            : 'ממתין לסיום קריאת המסמכים שצורפו (בדרך כלל פחות מדקה)…'}
        </p>
      )}
      <p className="muted small">הניסוח לוקח בדרך כלל דקה עד חמש דקות. אפשר לסגור את הדף בינתיים.</p>
    </form>
  );
}

export function Drafting({ c, onCaseLaw, onEdit }: { c: CaseDoc; onCaseLaw: () => void; onEdit?: (draftId: string) => void }) {
  const { user } = useAuth();
  const [drafts, setDrafts] = useState<DraftDoc[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';

  useEffect(() => watchDrafts(c.orgId, c.id, setDrafts, (e) => setError(errorMessage(e))), [c.orgId, c.id]);
  const current = drafts?.find((d) => d.id === open);

  return (
    <section className="stack">
      {error && <p className="error" role="alert">{error}</p>}
      {canEdit && !creating && (
        <div>
          <button className="btn" onClick={() => setCreating(true)}>
            טיוטה חדשה
          </button>
        </div>
      )}
      {creating && <NewDraft c={c} onDone={() => setCreating(false)} />}
      {drafts?.length === 0 && !creating && (
        <div className="card empty">
          <h2>אין עדיין טיוטות בתיק</h2>
          <p className="muted">בוחרים סוג מסמך, מסמכי מקור ודוגמאות, ומקבלים טיוטה בקובץ Word.</p>
        </div>
      )}
      {drafts && drafts.length > 0 && (
        <ul className="doc-list">
          {drafts.map((d) => (
            <li key={d.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{d.draft?.title || d.docType || 'טיוטה (מזהה את סוג המסמך)'}</div>
                <div className="doc-meta">
                  {d.docType && <span className="doc-type">{d.docType}</span>}
                  {d.createdAt && <span>{d.createdAt.toDate().toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' })}</span>}
                  <span className={`status status-${d.status === 'processing' || d.status === 'queued' ? 'processing' : d.status}`}>
                    {DRAFT_STATUS[d.status]}
                  </span>
                </div>
                {d.status === 'failed' && <p className="error-text small">{DRAFT_ERRORS[d.processingError ?? 'failed'] ?? DRAFT_ERRORS.failed}</p>}
              </div>
              <div className="doc-actions">
                {d.status === 'ready' && (
                  <>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        if (open !== d.id) void recordAccess(c.orgId, c.id, 'draft.viewed', d.id).catch(() => undefined);
                        setOpen(open === d.id ? null : d.id);
                      }}
                    >
                      {open === d.id ? 'הסתרה' : 'תצוגה'}
                    </button>
                    <button className="btn btn-sm" onClick={() => void downloadDraft(d).catch((e) => setError(errorMessage(e)))}>
                      הורדת Word
                    </button>
                    {canEdit && onEdit && (
                      <button className="btn btn-secondary btn-sm" onClick={() => onEdit(d.id)}>
                        עריכה
                      </button>
                    )}
                  </>
                )}
                {(c.myRole === 'owner' || d.createdBy === user?.uid) && (
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => confirm('למחוק את הטיוטה?') && void deleteDraft(c.orgId, c.id, d.id).catch((e) => setError(errorMessage(e)))}
                  >
                    מחיקה
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {current?.draft && (
        <div className="stack">
          {current.draft.openIssues.length > 0 && (
            <div className="card warn">
              <h3>לבדיקה לפני שימוש</h3>
              <ul>
                {current.draft.openIssues.map((x, i) => (
                  <li key={i}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {current.draft.citations.length > 0 && (
            <div className="card">
              <h3>הפניות שיש לאמת ({current.draft.citations.length})</h3>
              <p className="muted small">
                ההפניות נשמרו בלשונית{' '}
                <button className="link-btn" onClick={onCaseLaw}>
                  פסיקה
                </button>
                , עם קישור לבדיקה בנבו.
              </p>
            </div>
          )}
          <Preview d={current.draft} />
        </div>
      )}
    </section>
  );
}
