'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { AppShell } from '@/components/AppShell';
import { AUDIT_LABELS } from '@/lib/audit';
import { useAuth } from '@/lib/auth';
import {
  UNIT_LABELS,
  adminEndTrial,
  adminSetTrial,
  adminSetUserLimits,
  adminTraffic,
  adminUserTraffic,
  fmtDate,
  fmtNum,
  fmtUsd,
  costLimitFor, limitFor,
  userLabel,
  type PaymentReview,
  type TrafficDetail,
  type TrafficUser,
  type TrialSettings,
  type Unit,
} from '@/lib/platform';
import { adminCancelSubscription, adminGetPlans, adminResolvePayment, adminSetPlans, fmtIls, type Plan } from '@/lib/billing';
import { errorMessage } from '@/lib/types';

const UNITS: Unit[] = ['drafts', 'edits', 'documents'];
const FILTERS = { all: 'כולם', guest: 'אנונימיים', member: 'רשומים', full: 'ניצלו מכסה' } as const;
type Filter = keyof typeof FILTERS;

const fmtTime = (ms: number | null) => (ms ? new Date(ms).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
const TYPES: [string, string][] = [
  ['pdf', 'PDF'],
  ['word', 'Word'],
  ['image/', 'תמונה'],
  ['text/', 'טקסט'],
];
const typeLabel = (t: string) => TYPES.find(([k]) => t.includes(k))?.[1] ?? 'אחר';
const STATUS: Record<string, string> = { ready: 'נקרא', failed: 'נכשל' };

/** שדה ריק = ברירת המחדל. אפס הוא ערך תקין: חסימה של הפעולה. */
const toLimit = (s: string) => (s.trim() === '' ? null : Number(s));

/** שמירה עם הודעת הצלחה או שגיאה */
function useSave() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  async function save(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMsg('');
    setError('');
    try {
      await fn();
      setMsg(done);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const status = (
    <>
      {msg && <p className="success" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
  return { busy, save, status };
}

function TrialForm({ trial, todayUsd, onSaved }: { trial: TrialSettings; todayUsd: number; onSaved: () => void }) {
  const { busy, save, status } = useSave();
  const [enabled, setEnabled] = useState(trial.enabled);
  const keys = [...UNITS, 'userUsd', 'paidUserUsd', 'dailyUsd'] as const;
  const [v, setV] = useState(() => Object.fromEntries(keys.map((k) => [k, String(trial[k])])) as Record<(typeof keys)[number], string>);
  const labels = { ...UNIT_LABELS, userUsd: 'עלות חודשית למשתמש בניסיון ($)', paidUserUsd: 'עלות חודשית למשתמש ששילם ($)', dailyUsd: 'עלות יומית לכל המשתמשים בניסיון ($)' };

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const n = Object.fromEntries(keys.map((k) => [k, Number(v[k])])) as Omit<TrialSettings, 'enabled'>;
    void save(() => adminSetTrial({ enabled, ...n }).then(onSaved), 'ההגדרות נשמרו ונכנסו לתוקף.');
  }

  return (
    <section className="card" aria-labelledby="trial-h">
      <h2 id="trial-h">ניסיון חינמי</h2>
      <p className="muted small" style={{ margin: 0 }}>
        חל על מי שמשתמש בבוט בלי חשבון, ועל מי שפתח חשבון דרך הבוט עד שמסיימים לו את הניסיון. המכסות הן לכל תקופת הניסיון.
      </p>
      <p className={todayUsd >= trial.dailyUsd ? 'error' : 'small'} style={{ margin: 0 }}>
        היום נוצלו {fmtUsd(todayUsd)} מתוך {fmtUsd(trial.dailyUsd)} לכל המשתמשים בניסיון.
        {todayUsd >= trial.dailyUsd && ' הבוט עצר אותם עד מחר.'}
      </p>
      <form className="stack" onSubmit={onSubmit}>
        <label className="check">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          <span>אפשר להשתמש בבוט בלי חשבון</span>
        </label>
        <div className="row">
          {keys.map((k) => (
            <label className="field" key={k}>
              <span>{labels[k]}</span>
              <input type="number" min="0" step={k.endsWith('Usd') ? '0.5' : '1'} required dir="ltr" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
            </label>
          ))}
          <button className="btn" disabled={busy}>
            שמירה
          </button>
        </div>
      </form>
      {status}
    </section>
  );
}

const REASONS: Record<PaymentReview['reasons'][number], string> = {
  amount: 'הסכום שונה ממה שנמכר, ולכן לא נוספה יתרה',
  reused: 'אותו תשלום שולם פעמיים',
  canceled: 'חיוב אחרי שהמנוי בוטל',
  double: 'מנוי נוסף כשכבר היה מנוי',
  'not-eligible': 'המשתמש כבר לא בניסיון ולא היה צריך לשלם',
};

function Review({ items, users, onSaved }: { items: PaymentReview[]; users: TrafficUser[]; onSaved: () => void }) {
  const { busy, save, status } = useSave();
  return (
    <section className="card" aria-labelledby="review-h">
      <h2 id="review-h">חיובים לבדיקה ({fmtNum(items.length)})</h2>
      <p className="muted small" style={{ margin: 0 }}>
        בדקו אותם אצל חברת הסליקה, ואם צריך החזירו שם את הכסף.
      </p>
      <ul className="plain-list">
        {items.map((p) => (
          <li key={p.id} className="row">
            <span>
              {userLabel(users.find((u) => u.uid === p.uid) ?? { uid: p.uid, email: null, guest: false })} · <bdi>{fmtIls(p.amountIls)}</bdi> · {p.reasons.map((x) => REASONS[x]).join('; ')}{' '}
              <span className="muted small">{fmtTime(p.at)}</span>
            </span>
            <button className="btn btn-secondary" disabled={busy} onClick={() => void save(() => adminResolvePayment({ id: p.id }).then(onSaved), 'סומן כטופל.')}>
              טופל
            </button>
          </li>
        ))}
      </ul>
      {status}
    </section>
  );
}

type PlanDraft = Record<keyof Omit<Plan, 'id'>, string>;

function PlansForm() {
  const { busy, save, status } = useSave();
  const [open, setOpen] = useState(true);
  const [v, setV] = useState<Record<Plan['id'], PlanDraft>>();
  const [error, setError] = useState('');

  useEffect(() => {
    adminGetPlans({})
      .then((r) => {
        setOpen(r.open);
        setV(Object.fromEntries(r.plans.map((p) => [p.id, { name: p.name, priceIls: p.priceIls?.toString() ?? '', drafts: String(p.drafts), edits: String(p.edits), documents: String(p.documents) }])) as Record<Plan['id'], PlanDraft>);
      })
      .catch((e) => setError(errorMessage(e)));
  }, []);

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!v) return;
    const plan = (p: PlanDraft) => ({ name: p.name, priceIls: toLimit(p.priceIls), drafts: Number(p.drafts), edits: Number(p.edits), documents: Number(p.documents) });
    void save(() => adminSetPlans({ pack: plan(v.pack), monthly: plan(v.monthly) }), 'המחירים נשמרו. הם חלים על רכישות חדשות.');
  }

  return (
    <section className="card" aria-labelledby="plans-h">
      <h2 id="plans-h">חבילות ומחירים</h2>
      <p className="muted small" style={{ margin: 0 }}>
        מה שאפשר לקנות אחרי הניסיון. המחיר בשקלים, כולל מע&quot;מ. תוכנית בלי מחיר לא נמכרת. מה שנקנה ולא נוצל נשמר.
      </p>
      {!open && <p className="muted">הסליקה עוד לא מחוברת, ולכן המשתמשים לא רואים עדיין אפשרות לקנות. אפשר כבר לקבוע מחירים.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {v && (
        <form className="stack" onSubmit={onSubmit}>
          {(['pack', 'monthly'] as const).map((id) => (
            <fieldset key={id} className="row" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="sub-h">{id === 'pack' ? 'תשלום חד-פעמי' : 'חיוב כל חודש'}</legend>
              {(['name', 'priceIls', ...UNITS] as const).map((k) => (
                <label className="field" key={k}>
                  <span>{k === 'name' ? 'שם' : k === 'priceIls' ? 'מחיר (₪)' : UNIT_LABELS[k]}</span>
                  <input
                    type={k === 'name' ? 'text' : 'number'}
                    min={k === 'name' ? undefined : k === 'priceIls' ? 1 : 0}
                    step={k === 'priceIls' ? '0.01' : undefined}
                    dir={k === 'name' ? undefined : 'ltr'}
                    required={k !== 'priceIls'}
                    value={v[id][k]}
                    onChange={(e) => setV({ ...v, [id]: { ...v[id], [k]: e.target.value } })}
                  />
                </label>
              ))}
            </fieldset>
          ))}
          <div>
            <button className="btn" disabled={busy}>
              שמירת המחירים
            </button>
          </div>
        </form>
      )}
      {status}
    </section>
  );
}

function LimitsForm({ user, trial, self, onSaved }: { user: TrafficUser; trial: TrialSettings; self: boolean; onSaved: () => void }) {
  const { busy, save, status } = useSave();
  const str = (n: number | null) => n?.toString() ?? '';
  const [v, setV] = useState({
    drafts: str(user.limits.drafts),
    edits: str(user.limits.edits),
    documents: str(user.limits.documents),
    monthlyUsd: str(user.limits.monthlyUsd),
  });
  const [blocked, setBlocked] = useState(user.limits.blocked);
  const fallback = (k: Unit | 'monthlyUsd') => (user.trial ? String(k === 'monthlyUsd' ? (user.paid ? trial.paidUserUsd : trial.userUsd) : trial[k]) : 'ברירת מחדל');

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void save(
      () =>
        adminSetUserLimits({
          uid: user.uid,
          drafts: toLimit(v.drafts),
          edits: toLimit(v.edits),
          documents: toLimit(v.documents),
          monthlyUsd: toLimit(v.monthlyUsd),
          blocked,
        }).then(onSaved),
      'המכסה נשמרה ונכנסה לתוקף.',
    );
  }

  return (
    <>
      <h3 className="sub-h">המכסה של המשתמש</h3>
      <p className="muted small" style={{ margin: 0 }}>
        {user.trial ? 'סך הכול לתקופת הניסיון, כולל מה שכבר נוצל. מה שנקנה בתשלום נוסף על זה.' : 'לכל חודש קלנדרי.'} שדה ריק = ברירת המחדל. 0 = חסום.
      </p>
      <form className="stack" onSubmit={onSubmit}>
        <div className="row">
          {([...UNITS, 'monthlyUsd'] as const).map((k) => (
            <label className="field" key={k}>
              <span>{k === 'monthlyUsd' ? 'עלות חודשית ($)' : UNIT_LABELS[k]}</span>
              <input
                type="number"
                min="0"
                step={k === 'monthlyUsd' ? '0.5' : '1'}
                dir="ltr"
                placeholder={fallback(k)}
                value={v[k]}
                onChange={(e) => setV({ ...v, [k]: e.target.value })}
              />
            </label>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={blocked} disabled={self} onChange={(e) => setBlocked(e.target.checked)} />
          <span>השהיית השימוש (המשתמש לא יוכל לנסח, לתקן או להעלות)</span>
        </label>
        <div className="row">
          <button className="btn" disabled={busy}>
            שמירת המכסה
          </button>
          {user.trial && !user.guest && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy}
              onClick={() => {
                if (window.confirm('לסיים את הניסיון? מכסת הניסיון תוסר, והמשתמש יעבור לשימוש רגיל.')) {
                  void save(() => adminEndTrial({ uid: user.uid }).then(onSaved), 'הניסיון הסתיים.');
                }
              }}
            >
              סיום הניסיון ומעבר לשימוש רגיל
            </button>
          )}
        </div>
      </form>
      {status}
    </>
  );
}

function Details({ user, trial, self, onSaved, onClose }: { user: TrafficUser; trial: TrialSettings; self: boolean; onSaved: () => void; onClose: () => void }) {
  const [d, setD] = useState<TrafficDetail>();
  const [error, setError] = useState('');
  const { busy, save, status } = useSave();
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let alive = true;
    heading.current?.focus();
    adminUserTraffic({ uid: user.uid })
      .then((r) => alive && setD(r))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [user.uid]);

  return (
    <section className="card" aria-labelledby="detail-h">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 id="detail-h" ref={heading} tabIndex={-1}>
          {userLabel(user)}
        </h2>
        <button className="btn btn-secondary" onClick={onClose}>
          סגירה
        </button>
      </div>
      <dl className="kv">
        {user.joinedAt && (
          <>
            <dt>נרשם</dt>
            <dd>{fmtDate(user.joinedAt)}</dd>
          </>
        )}
        <dt>שימוש אחרון</dt>
        <dd>{fmtTime(user.lastAt)}</dd>
        {UNITS.map((k) => (
          <div key={k} style={{ display: 'contents' }}>
            <dt>{UNIT_LABELS[k]}</dt>
            <dd>{fmtNum(user.total[k])} בסך הכול</dd>
          </div>
        ))}
        <dt>הודעות בבוט</dt>
        <dd>{fmtNum(user.messages)}</dd>
        <dt>החודש</dt>
        <dd>
          {fmtUsd(user.costUsd)}, {fmtNum(user.ocrPages)} עמודי סריקה
        </dd>
      </dl>

      {user.subscription && (
        <div className="stack">
          <p style={{ margin: 0 }}>
            יש מנוי בתשלום{user.subscription === 'failed' ? ', והחיוב האחרון לא עבר' : ''}. השהיה או חסימה לא עוצרות את החיוב, ולכן קודם מבטלים את המנוי.
          </p>
          <div>
            <button
              className="btn btn-danger"
              disabled={busy}
              onClick={() => {
                if (window.confirm('לבטל את המנוי של המשתמש? לא יהיו חיובים נוספים.')) void save(() => adminCancelSubscription({ uid: user.uid }).then(onSaved), 'המנוי בוטל.');
              }}
            >
              ביטול המנוי
            </button>
          </div>
        </div>
      )}
      {status}
      <LimitsForm user={user} trial={trial} self={self} onSaved={onSaved} />

      {error && <p className="error" role="alert">{error}</p>}
      {!d && !error && <p className="muted">טוען פעילות…</p>}
      {d && (
        <div className="grid-2">
          <div>
            <h3 className="sub-h">קבצים שהעלה</h3>
            {d.files.length === 0 ? (
              <p className="muted small">אין קבצים.</p>
            ) : (
              <ul className="plain-list">
                {d.files.map((f, i) => (
                  <li key={i}>
                    <bdi>{typeLabel(f.type)}</bdi> · <bdi>{fmtSize(f.size)}</bdi>
                    {f.pages ? <> · <bdi>{f.pages} עמ&apos;</bdi></> : ''}
                    {STATUS[f.status] ? ` · ${STATUS[f.status]}` : ''} <span className="muted small">{fmtTime(f.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="sub-h">פעולות אחרונות</h3>
            {d.events.length === 0 ? (
              <p className="muted small">אין פעולות.</p>
            ) : (
              <ul className="plain-list">
                {d.events.map((e, i) => (
                  <li key={i}>
                    {AUDIT_LABELS[e.action] ?? 'פעולה אחרת'} <span className="muted small">{fmtTime(e.at)}</span>
                    {e.reason && <span className="small error"> סיבה: <bdi dir="ltr">{e.reason}</bdi></span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

const overCost = (u: TrafficUser, trial: TrialSettings) => {
  const l = costLimitFor(u, trial);
  return l !== null && u.costUsd >= l;
};

function Traffic() {
  const { platformAdmin, user: me } = useAuth();
  const [r, setR] = useState<Awaited<ReturnType<typeof adminTraffic>>>();
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [text, setText] = useState('');
  const [open, setOpen] = useState<string>();
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!platformAdmin) return;
    let alive = true;
    adminTraffic({})
      .then((x) => alive && setR(x))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [platformAdmin, version]);

  const rows = useMemo(() => {
    if (!r) return [];
    const full = (u: TrafficUser) =>
      overCost(u, r.trial) ||
      UNITS.some((k) => {
        const l = limitFor(u, r.trial, k);
        return l !== null && u.used[k] >= l;
      });
    const q = text.trim().toLowerCase();
    return r.users.filter(
      (u) =>
        (filter === 'all' || (filter === 'guest' ? u.guest : filter === 'member' ? !u.guest : full(u))) &&
        (!q || userLabel(u).toLowerCase().includes(q)),
    );
  }, [r, filter, text]);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;
  const selected = r?.users.find((u) => u.uid === open);

  return (
    <>
      <header className="page-header">
        <div>
          <h1>פעילות ומכסות</h1>
          <p className="muted">כמה כל משתמש עושה, באתר ובבוט, וכמה מותר לו. מוצגים נתוני שימוש בלבד, בלי תוכן ובלי שמות קבצים או תיקים.</p>
        </div>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      {!r && !error && <p className="muted">טוען…</p>}
      {r && (
        <>
          {!r.mailReady && (
            <p className="error" role="alert">
              שליחת המיילים לא מוגדרת (הסוד SMTP_URL), ולכן מי שמשתמש בבוט בלי חשבון לא יכול לפתוח חשבון.
            </p>
          )}
          {r.review.length > 0 && <Review items={r.review} users={r.users} onSaved={reload} />}
          <PlansForm />
          <TrialForm trial={r.trial} todayUsd={r.trialTodayUsd} onSaved={reload} />
          {selected && (
            <Details key={selected.uid} user={selected} trial={r.trial} self={selected.uid === me?.uid} onSaved={reload} onClose={() => setOpen(undefined)} />
          )}
          <section className="card" aria-labelledby="users-h">
            <h2 id="users-h">משתמשים ({fmtNum(rows.length)})</h2>
            <div className="row">
              <label className="field">
                <span>הצגה</span>
                <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
                  {Object.entries(FILTERS).map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" style={{ flex: 1, minWidth: 200 }}>
                <span>חיפוש לפי מייל או מזהה</span>
                <input value={text} onChange={(e) => setText(e.target.value)} />
              </label>
            </div>
            {rows.length === 0 ? (
              <p className="muted">אין משתמשים להצגה.</p>
            ) : (
              <div className="table-wrap">
                <table className="stack-table">
                  <thead>
                    <tr>
                      <th>משתמש</th>
                      <th>שימוש אחרון</th>
                      {UNITS.map((k) => (
                        <th key={k}>{UNIT_LABELS[k]}</th>
                      ))}
                      <th>עלות החודש</th>
                      <th>
                        <span className="sr-only">פעולות</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((u) => (
                      <tr key={u.uid}>
                        <td>
                          <span style={{ overflowWrap: 'anywhere' }}>{userLabel(u)}</span>{' '}
                          {u.trial && !u.guest && <span className="badge">{u.subscription ? 'מנוי' : u.paid ? 'שילם' : 'ניסיון'}</span>}
                          {(u.limits.blocked || u.disabled) && <span className="badge badge-danger">מושהה</span>}
                        </td>
                        <td data-label="שימוש אחרון">{fmtTime(u.lastAt)}</td>
                        {UNITS.map((k) => {
                          const l = limitFor(u, r.trial, k);
                          return (
                            <td key={k} data-label={UNIT_LABELS[k]}>
                              {l === null ? fmtNum(u.used[k]) : `${fmtNum(u.used[k])} מתוך ${fmtNum(l)}`}
                            </td>
                          );
                        })}
                        <td data-label="עלות החודש">
                          {costLimitFor(u, r.trial) === null ? fmtUsd(u.costUsd) : <>{fmtUsd(u.costUsd)} מתוך {fmtUsd(costLimitFor(u, r.trial)!)}</>}
                          {overCost(u, r.trial) && <span className="badge badge-danger">נעצר</span>}
                        </td>
                        <td>
                          <button className="btn btn-secondary" onClick={() => setOpen(u.uid)} aria-label={`פירוט ומכסה: ${userLabel(u)}`}>
                            פירוט ומכסה
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="muted small" style={{ margin: 0 }}>
              למשתמשים בניסיון המספרים הם לכל התקופה, ולשאר הם לחודש הנוכחי. הספירה התחילה עם השקת המסך הזה.
              {r.truncated && ' מוצגים 1,000 המשתמשים הראשונים.'}
            </p>
          </section>
        </>
      )}
    </>
  );
}

export default function TrafficPage() {
  return (
    <AppShell>
      <Traffic />
    </AppShell>
  );
}
