'use client';

import { useState, type FormEvent } from 'react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { firebase } from '@/lib/firebase';
import { CASE_TYPE_LABELS, LEGAL_FIELDS, errorMessage, type CaseDoc, type Deadline } from '@/lib/types';

function fmtDate(d: string) {
  const [y, m, day] = d.split('-');
  return y && m && day ? `${day}.${m}.${y}` : d;
}

export function daysUntil(date: string): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((new Date(`${date}T00:00:00`).getTime() - today.getTime()) / 86_400_000);
}

export function DeadlineBadge({ date }: { date: string }) {
  const n = daysUntil(date);
  const cls = n < 0 ? 'past' : n <= 7 ? 'soon' : 'later';
  const text = n < 0 ? 'עבר' : n === 0 ? 'היום' : n === 1 ? 'מחר' : `בעוד ${n} ימים`;
  return <span className={`deadline-badge ${cls}`}>{text}</span>;
}

function View({ c, clientName }: { c: CaseDoc; clientName?: string }) {
  const rows: [string, string | undefined][] = [
    ['סוג', CASE_TYPE_LABELS[c.caseType]],
    ['לקוח', clientName],
    ['תחום', c.field],
    ['מספר הליך', c.caseNumber],
    ['ערכאה', c.court],
    ['שופט/ת', c.judge],
    ['סטטוס', c.status === 'closed' ? 'סגור' : 'פתוח'],
  ];
  const deadlines = [...(c.deadlines ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  return (
    <div className="details-grid">
      <section className="card">
        <h2>פרטי התיק</h2>
        <dl className="details">
          {rows
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k} className="details-row">
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          {!!c.tags?.length && (
            <div className="details-row">
              <dt>תגיות</dt>
              <dd>{c.tags.map((t) => `#${t}`).join(' ')}</dd>
            </div>
          )}
        </dl>
        {c.notes && (
          <>
            <h3 className="sub-h">הערות</h3>
            <p className="pre">{c.notes}</p>
          </>
        )}
      </section>
      <section className="card">
        <h2>צדדים</h2>
        {c.represents && (
          <p>
            טיוטות נכתבות מטעם: <strong>{c.represents}</strong>
          </p>
        )}
        {c.parties?.length ? (
          <ul className="plain-list">
            {c.parties.map((p, i) => (
              <li key={i}>
                <strong>{p.name}</strong>
                {p.role && <span className="muted"> · {p.role}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">לא הוזנו צדדים.</p>
        )}
        <h2 className="sub-h2">מועדים</h2>
        {deadlines.length ? (
          <ul className="plain-list">
            {deadlines.map((d, i) => (
              <li key={i} className="deadline-row">
                <span>
                  <strong>{fmtDate(d.date)}</strong> · {d.title}
                </span>
                <DeadlineBadge date={d.date} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">אין מועדים.</p>
        )}
      </section>
    </div>
  );
}

function Editor({ c, onDone }: { c: CaseDoc; onDone: (patch: Partial<CaseDoc>) => void }) {
  const [title, setTitle] = useState(c.title);
  const [field, setField] = useState(c.field ?? '');
  const [caseNumber, setCaseNumber] = useState(c.caseNumber ?? '');
  const [court, setCourt] = useState(c.court ?? '');
  const [judge, setJudge] = useState(c.judge ?? '');
  const [tags, setTags] = useState((c.tags ?? []).join(', '));
  const [notes, setNotes] = useState(c.notes ?? '');
  const [status, setStatus] = useState(c.status === 'closed' ? 'closed' : 'open');
  const [parties, setParties] = useState(c.parties?.length ? c.parties : [{ name: '', role: '' }]);
  const [deadlines, setDeadlines] = useState<Deadline[]>(c.deadlines?.length ? c.deadlines : []);
  const [represents, setRepresents] = useState(c.represents ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const patch = {
      title: title.trim(),
      field,
      caseNumber: caseNumber.trim(),
      court: court.trim(),
      judge: judge.trim(),
      tags: tags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 30),
      notes: notes.trim(),
      status,
      parties: parties.filter((p) => p.name.trim()).map((p) => ({ name: p.name.trim(), role: p.role.trim() })),
      represents: represents.trim(),
      deadlines: deadlines.filter((d) => d.date && d.title.trim()).map((d) => ({ date: d.date, title: d.title.trim() })),
    };
    try {
      await updateDoc(doc(firebase().db, 'orgs', c.orgId, 'cases', c.id), { ...patch, updatedAt: serverTimestamp() });
      onDone(patch);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={onSubmit}>
      <h2>עריכת פרטי התיק</h2>
      <label className="field">
        <span>שם התיק</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />
      </label>
      <div className="row">
        <label className="field">
          <span>תחום משפטי</span>
          <select value={field} onChange={(e) => setField(e.target.value)}>
            <option value="">לא נבחר</option>
            {LEGAL_FIELDS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>סטטוס</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="open">פתוח</option>
            <option value="closed">סגור</option>
          </select>
        </label>
      </div>
      <div className="row">
        <label className="field">
          <span>מספר הליך</span>
          <input value={caseNumber} onChange={(e) => setCaseNumber(e.target.value)} maxLength={100} />
        </label>
        <label className="field">
          <span>ערכאה</span>
          <input value={court} onChange={(e) => setCourt(e.target.value)} maxLength={200} />
        </label>
        <label className="field">
          <span>שופט/ת</span>
          <input value={judge} onChange={(e) => setJudge(e.target.value)} maxLength={200} />
        </label>
      </div>

      <fieldset className="fieldset">
        <legend>צדדים</legend>
        {parties.map((p, i) => (
          <div className="row" key={i}>
            <label className="field">
              <span className="sr-only">שם הצד {i + 1}</span>
              <input
                placeholder="שם"
                value={p.name}
                onChange={(e) => setParties(parties.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
              />
            </label>
            <label className="field">
              <span className="sr-only">תפקיד הצד {i + 1}</span>
              <input
                placeholder="תפקיד (תובע, נאשם, עורר…)"
                value={p.role}
                onChange={(e) => setParties(parties.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)))}
              />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setParties(parties.filter((_, j) => j !== i))}>
              הסרה
            </button>
          </div>
        ))}
        <button type="button" className="link-btn" onClick={() => setParties([...parties, { name: '', role: '' }])}>
          + הוספת צד
        </button>
        {c.track !== 'judicial' && (
          <label className="field">
            <span>את מי אתם מייצגים? הטיוטות ייכתבו מטעם הצד הזה</span>
            <input placeholder="למשל: התובעת (רות כהן)" value={represents} onChange={(e) => setRepresents(e.target.value)} maxLength={100} />
          </label>
        )}
      </fieldset>

      <fieldset className="fieldset">
        <legend>מועדים</legend>
        {deadlines.map((d, i) => (
          <div className="row" key={i}>
            <label className="field">
              <span className="sr-only">תאריך מועד {i + 1}</span>
              <input
                type="date"
                value={d.date}
                onChange={(e) => setDeadlines(deadlines.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))}
              />
            </label>
            <label className="field">
              <span className="sr-only">תיאור מועד {i + 1}</span>
              <input
                placeholder="למשל: הגשת ערר, דיון הוכחות"
                value={d.title}
                onChange={(e) => setDeadlines(deadlines.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))}
              />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDeadlines(deadlines.filter((_, j) => j !== i))}>
              הסרה
            </button>
          </div>
        ))}
        <button type="button" className="link-btn" onClick={() => setDeadlines([...deadlines, { date: '', title: '' }])}>
          + הוספת מועד
        </button>
      </fieldset>

      <label className="field">
        <span>תגיות (מופרדות בפסיק)</span>
        <input value={tags} onChange={(e) => setTags(e.target.value)} />
      </label>
      <label className="field">
        <span>הערות</span>
        <textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={5000} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="btn" disabled={busy}>
          שמירה
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => onDone({})}>
          ביטול
        </button>
      </div>
    </form>
  );
}

export function CaseDetails({
  c,
  clientName,
  onChange,
}: {
  c: CaseDoc;
  clientName?: string;
  onChange: (patch: Partial<CaseDoc>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const canEdit = c.myRole === 'owner' || c.myRole === 'editor';
  if (editing)
    return (
      <Editor
        c={c}
        onDone={(patch) => {
          setEditing(false);
          if (Object.keys(patch).length) onChange(patch);
        }}
      />
    );
  return (
    <div className="stack">
      {canEdit && (
        <div>
          <button className="btn btn-secondary" onClick={() => setEditing(true)}>
            עריכת פרטים
          </button>
        </div>
      )}
      <View c={c} clientName={clientName} />
    </div>
  );
}
