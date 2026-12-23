'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import {
  FEATURE_LABELS,
  adminSetLimits,
  adminSetPricing,
  adminSetProvider,
  adminUpdateOrg,
  adminUsage,
  fmtNum,
  fmtUsd,
  type Limits,
  type LlmProvider,
  type ModelPrice,
  type Pricing,
  type UsageReport,
} from '@/lib/platform';
import { errorMessage } from '@/lib/types';

/** 12 החודשים האחרונים, מהחדש לישן */
function lastMonths(): string[] {
  const now = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    return d.toISOString().slice(0, 7);
  });
}
const monthLabel = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric', timeZone: 'UTC' });

const toNum = (s: string): number | null => {
  const n = Number(s);
  return s.trim() && Number.isFinite(n) && n > 0 ? n : null;
};

function Meter({ used, limit }: { used: number; limit: number | null }) {
  if (!limit) return <span className="muted small">ללא תקרה</span>;
  const pct = Math.min(100, (used / limit) * 100);
  return (
    <span className="meter" title={`${fmtUsd(used)} מתוך ${fmtUsd(limit)}`}>
      <span className="meter-track" aria-hidden="true">
        <span className={`meter-fill ${pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''}`} style={{ width: `${pct}%` }} />
      </span>
      <span className="small">
        {Math.round(pct)}% מתוך {fmtUsd(limit)}
      </span>
    </span>
  );
}

const PROVIDERS: { value: LlmProvider; label: string; note: string }[] = [
  {
    value: 'vertex',
    label: 'Google Cloud (Vertex AI), אזור אירופה',
    note: 'ברירת המחדל. החיוב דרך חשבון Google Cloud, והנתונים מעובדים באירופה. כפוף למכסות של Google.',
  },
  {
    value: 'anthropic',
    label: 'Anthropic API ישירות',
    note: 'החיוב דרך חשבון ב-Claude Console. דורש סוד ANTHROPIC_API_KEY ב-Secret Manager. העיבוד אינו מוגבל לאירופה.',
  },
];

function ProviderForm({ provider, onSaved }: { provider: LlmProvider; onSaved: () => void }) {
  const [value, setValue] = useState<LlmProvider>(provider);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    setError('');
    try {
      await adminSetProvider({ provider: value });
      setMsg('הספק עודכן. השינוי נכנס לתוקף תוך כ-15 שניות.');
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="provider-h">
      <h2 id="provider-h">ספק המודלים</h2>
      <form onSubmit={onSubmit}>
        <fieldset className="stack" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="sr-only">ספק המודלים</legend>
          {PROVIDERS.map((p) => (
            <label key={p.value} className="source-row">
              <input
                type="radio"
                name="provider"
                value={p.value}
                checked={value === p.value}
                onChange={() => setValue(p.value)}
              />
              <span>
                <strong>{p.label}</strong>
                {provider === p.value && <span className="badge badge-ok" style={{ marginInlineStart: 8 }}>פעיל</span>}
                <br />
                <span className="muted small">{p.note}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <button className="btn" disabled={busy || value === provider} style={{ marginTop: 12 }}>
          שמירה
        </button>
      </form>
      {msg && <p className="success" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function LimitsForm({ limits, onSaved }: { limits: Limits; onSaved: () => void }) {
  const [g, setG] = useState(limits.globalMonthlyUsd?.toString() ?? '');
  const [o, setO] = useState(limits.defaultOrgMonthlyUsd?.toString() ?? '');
  const [u, setU] = useState(limits.defaultUserMonthlyUsd?.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    setError('');
    try {
      await adminSetLimits({ globalMonthlyUsd: toNum(g), defaultOrgMonthlyUsd: toNum(o), defaultUserMonthlyUsd: toNum(u) });
      setMsg('התקרות נשמרו ונכנסות לתוקף מיד.');
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="limits-h">
      <h2 id="limits-h">תקרות עלות חודשיות</h2>
      <p className="muted small" style={{ margin: 0 }}>
        בדולרים, לכל חודש קלנדרי. כשתקרה מתמלאת, פעולות שעולות כסף (סריקה, סיווג, ניסוח, עריכה) נחסמות עם הודעה ברורה עד
        תחילת החודש הבא או עד שהתקרה תוגדל. שדה ריק = ללא תקרה. הבדיקה נעשית לפני כל פעולה, ולכן פעולה שכבר התחילה
        מסתיימת וייתכנו חריגות קטנות.
      </p>
      <form className="row" onSubmit={onSubmit}>
        <label className="field">
          <span>כל המערכת</span>
          <input type="number" min="0" step="1" dir="ltr" value={g} onChange={(e) => setG(e.target.value)} placeholder="ללא" />
        </label>
        <label className="field">
          <span>לכל ארגון (ברירת מחדל)</span>
          <input type="number" min="0" step="1" dir="ltr" value={o} onChange={(e) => setO(e.target.value)} placeholder="ללא" />
        </label>
        <label className="field">
          <span>לכל משתמש</span>
          <input type="number" min="0" step="1" dir="ltr" value={u} onChange={(e) => setU(e.target.value)} placeholder="ללא" />
        </label>
        <button className="btn" disabled={busy}>
          שמירה
        </button>
      </form>
      {msg && <p className="success" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

function PricingForm({ pricing, onSaved }: { pricing: Pricing; onSaved: () => void }) {
  const [models, setModels] = useState<Record<string, Record<keyof ModelPrice, string>>>(() =>
    Object.fromEntries(
      Object.entries(pricing.models).map(([m, p]) => [
        m,
        { input: String(p.input), output: String(p.output), cacheRead: String(p.cacheRead), cacheWrite: String(p.cacheWrite) },
      ]),
    ),
  );
  const [ocr, setOcr] = useState(String(pricing.ocrPer1000Pages));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    setError('');
    try {
      const n = (s: string) => Math.max(0, Number(s) || 0);
      await adminSetPricing({
        models: Object.fromEntries(
          Object.entries(models).map(([m, p]) => [m, { input: n(p.input), output: n(p.output), cacheRead: n(p.cacheRead), cacheWrite: n(p.cacheWrite) }]),
        ),
        ocrPer1000Pages: n(ocr),
      });
      setMsg('המחירון נשמר. הוא חל על שימוש מעכשיו והלאה; עלויות שכבר נרשמו לא מחושבות מחדש.');
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const cols: [keyof ModelPrice, string][] = [
    ['input', 'קלט'],
    ['output', 'פלט'],
    ['cacheRead', 'קריאה ממטמון'],
    ['cacheWrite', 'כתיבה למטמון'],
  ];

  return (
    <details className="card">
      <summary>
        <strong>מחירון לחישוב העלות</strong>
      </summary>
      <p className="muted small">
        דולר למיליון טוקנים. ברירת המחדל היא מחירי Anthropic הרשמיים; ב-Vertex AI באזור eu המחיר עשוי להיות שונה מעט. עדכנו
        לפי המחירון של Google Cloud כדי שההערכה תתאים לחשבונית.
      </p>
      <form className="form" onSubmit={onSubmit}>
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr>
                <th>מודל</th>
                {cols.map(([, l]) => (
                  <th key={l}>{l}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(models).map(([m, p]) => (
                <tr key={m}>
                  <td dir="ltr" style={{ textAlign: 'right' }}>
                    {m}
                  </td>
                  {cols.map(([k, l]) => (
                    <td key={k} data-label={l}>
                      <input
                        type="number"
                        min="0"
                        step="0.001"
                        dir="ltr"
                        aria-label={`${m} ${l}`}
                        value={p[k]}
                        onChange={(e) => setModels((all) => ({ ...all, [m]: { ...all[m], [k]: e.target.value } }))}
                        style={{ maxWidth: 110 }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <label className="field" style={{ maxWidth: 260 }}>
          <span>סריקת OCR, דולר ל-1,000 עמודים</span>
          <input type="number" min="0" step="0.01" dir="ltr" value={ocr} onChange={(e) => setOcr(e.target.value)} />
        </label>
        <div className="row">
          <button className="btn" disabled={busy}>
            שמירת מחירון
          </button>
        </div>
        {msg && <p className="success" role="status">{msg}</p>}
        {error && <p className="error" role="alert">{error}</p>}
      </form>
    </details>
  );
}

function OrgBudget({ orgId, value, onSaved }: { orgId: string; value: number | null; onSaved: () => void }) {
  const [v, setV] = useState(value?.toString() ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty = (toNum(v) ?? null) !== (value ?? null);
  return (
    <span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
      <input
        type="number"
        min="0"
        step="1"
        dir="ltr"
        aria-label="תקרה חודשית לארגון"
        placeholder="ברירת מחדל"
        value={v}
        onChange={(e) => setV(e.target.value)}
        style={{ maxWidth: 120 }}
      />
      {dirty && (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await adminUpdateOrg({ orgId, monthlyBudgetUsd: toNum(v) });
              onSaved();
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          שמירה
        </button>
      )}
      {error && <span className="error-text">{error}</span>}
    </span>
  );
}

function Usage() {
  const { platformAdmin } = useAuth();
  const months = useMemo(() => lastMonths(), []);
  const [month, setMonth] = useState(months[0]);
  const [r, setR] = useState<UsageReport | null>(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!platformAdmin) return;
    let alive = true;
    adminUsage({ month })
      .then((x) => alive && setR(x))
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [platformAdmin, month, version]);

  if (!platformAdmin) return <p className="error">העמוד זמין למנהלי מערכת בלבד.</p>;

  const current = month === months[0];
  const maxDay = Math.max(0.0001, ...(r?.days.map((d) => d.costUsd) ?? [0]));
  const models = Object.entries(r?.total.byModel ?? {}).sort((a, b) => (b[1].costUsd ?? 0) - (a[1].costUsd ?? 0));
  const features = Object.entries(r?.total.byFeature ?? {}).sort((a, b) => (b[1].costUsd ?? 0) - (a[1].costUsd ?? 0));
  const ocrCost = r ? (r.total.ocrPages * r.pricing.ocrPer1000Pages) / 1000 : 0;

  return (
    <>
      <header className="page-header">
        <div>
          <h1>שימוש ועלויות</h1>
          <p className="muted">
            הערכה לפי הטוקנים שכל קריאה למודל החזירה ולפי המחירון למטה. החשבון הסופי מגיע מ-Google Cloud Billing.
          </p>
        </div>
        <label className="field" style={{ minWidth: 180 }}>
          <span className="sr-only">חודש</span>
          <select
            value={month}
            onChange={(e) => {
              setR(null);
              setError('');
              setMonth(e.target.value);
            }}
          >
            {months.map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
        </label>
      </header>

      {error && <p className="error" role="alert">{error}</p>}
      {!r && !error && <p className="muted">טוען…</p>}

      {r && (
        <>
          <div className="stats" role="list">
            <div className="stat" role="listitem">
              <strong>{fmtUsd(r.total.costUsd)}</strong>
              <span>עלות {current ? 'החודש עד כה' : 'בחודש'}</span>
            </div>
            <div className="stat" role="listitem">
              <strong>{r.limits.globalMonthlyUsd ? fmtUsd(r.limits.globalMonthlyUsd) : 'ללא'}</strong>
              <span>תקרת המערכת</span>
              {r.limits.globalMonthlyUsd && <Meter used={r.total.costUsd} limit={r.limits.globalMonthlyUsd} />}
            </div>
            <div className="stat" role="listitem">
              <strong>{fmtNum(r.total.calls)}</strong>
              <span>קריאות למודלים</span>
            </div>
            <div className="stat" role="listitem">
              <strong>{fmtNum(r.total.ocrPages)}</strong>
              <span>עמודים שנסרקו ({fmtUsd(ocrCost)})</span>
            </div>
          </div>

          <section className="card" aria-labelledby="days-h">
            <h2 id="days-h">עלות לפי יום</h2>
            {r.days.length === 0 ? (
              <p className="muted small">אין עדיין שימוש בחודש הזה.</p>
            ) : (
              <ol className="day-bars" aria-label="עלות לפי יום">
                {r.days.map((d) => (
                  <li key={d.day} title={`${Number(d.day)} ב${monthLabel(month)}: ${fmtUsd(d.costUsd)}, ${d.calls} קריאות`}>
                    <span className="day-bar" style={{ height: `${Math.max(2, (d.costUsd / maxDay) * 100)}%` }} />
                    <span className="day-label">{Number(d.day)}</span>
                    <span className="sr-only">{fmtUsd(d.costUsd)}</span>
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="card" aria-labelledby="orgs-h">
            <h2 id="orgs-h">לפי ארגון</h2>
            <div className="table-wrap">
              <table className="stack-table">
                <thead>
                  <tr>
                    <th>ארגון</th>
                    <th>עלות</th>
                    <th>ניצול התקרה</th>
                    <th>תקרה חודשית ($)</th>
                  </tr>
                </thead>
                <tbody>
                  {r.orgs.map((o) => (
                    <tr key={o.orgId}>
                      <td>
                        {o.orgId.startsWith('_') ? (
                          <span>{o.name}</span>
                        ) : (
                          <Link href={`/admin/orgs/view?id=${encodeURIComponent(o.orgId)}`}>{o.name}</Link>
                        )}
                      </td>
                      <td data-label="עלות">{fmtUsd(o.costUsd)}</td>
                      <td data-label="ניצול">
                        <Meter used={o.costUsd} limit={o.effectiveBudgetUsd} />
                      </td>
                      <td data-label="תקרה">
                        {o.orgId.startsWith('_') ? (
                          <span className="muted small">לפי תקרת המשתמש</span>
                        ) : (
                          <OrgBudget key={`${o.orgId}-${o.monthlyBudgetUsd}`} orgId={o.orgId} value={o.monthlyBudgetUsd} onSaved={reload} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small" style={{ margin: 0 }}>
              תקרה ריקה לארגון = ברירת המחדל ({r.limits.defaultOrgMonthlyUsd ? fmtUsd(r.limits.defaultOrgMonthlyUsd) : 'ללא תקרה'}).
            </p>
          </section>

          <div className="grid-2">
            <section className="card" aria-labelledby="models-h">
              <h2 id="models-h">לפי מודל</h2>
              {models.length === 0 ? (
                <p className="muted small">אין עדיין קריאות.</p>
              ) : (
                <div className="table-wrap">
                  <table className="stack-table">
                    <thead>
                      <tr>
                        <th>מודל</th>
                        <th>קריאות</th>
                        <th>טוקנים (קלט / פלט)</th>
                        <th>עלות</th>
                      </tr>
                    </thead>
                    <tbody>
                      {models.map(([m, v]) => (
                        <tr key={m}>
                          <td dir="ltr" style={{ textAlign: 'right' }}>
                            {m}
                          </td>
                          <td data-label="קריאות">{fmtNum(v.calls ?? 0)}</td>
                          <td data-label="טוקנים">
                            {fmtNum((v.inputTokens ?? 0) + (v.cacheReadTokens ?? 0) + (v.cacheWriteTokens ?? 0))} / {fmtNum(v.outputTokens ?? 0)}
                          </td>
                          <td data-label="עלות">{fmtUsd(v.costUsd ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="card" aria-labelledby="features-h">
              <h2 id="features-h">לפי פעולה</h2>
              {features.length === 0 ? (
                <p className="muted small">אין עדיין שימוש.</p>
              ) : (
                <div className="table-wrap">
                  <table className="stack-table">
                    <thead>
                      <tr>
                        <th>פעולה</th>
                        <th>קריאות</th>
                        <th>עלות</th>
                      </tr>
                    </thead>
                    <tbody>
                      {features.map(([f, v]) => (
                        <tr key={f}>
                          <td>{FEATURE_LABELS[f] ?? f}</td>
                          <td data-label="קריאות">{fmtNum(v.calls ?? 0)}</td>
                          <td data-label="עלות">{fmtUsd(v.costUsd ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="muted small" style={{ margin: 0 }}>
                עיבוד מסמכים כולל גם את עלות הסריקה (OCR).
              </p>
            </section>
          </div>

          <section className="card" aria-labelledby="users-h">
            <h2 id="users-h">לפי משתמש</h2>
            {r.users.length === 0 ? (
              <p className="muted small">אין עדיין שימוש.</p>
            ) : (
              <div className="table-wrap">
                <table className="stack-table">
                  <thead>
                    <tr>
                      <th>משתמש</th>
                      <th>קריאות</th>
                      <th>עמודים שנסרקו</th>
                      <th>עלות</th>
                      <th>ניצול התקרה</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.users.map((u) => (
                      <tr key={u.uid}>
                        <td dir="ltr" style={{ textAlign: 'right' }}>
                          <Link href={`/admin/users?email=${encodeURIComponent(u.email)}`}>{u.email}</Link>
                        </td>
                        <td data-label="קריאות">{fmtNum(u.calls)}</td>
                        <td data-label="עמודים">{fmtNum(u.ocrPages)}</td>
                        <td data-label="עלות">{fmtUsd(u.costUsd)}</td>
                        <td data-label="ניצול">
                          <Meter used={u.costUsd} limit={r.limits.defaultUserMonthlyUsd} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <ProviderForm key={r.provider} provider={r.provider} onSaved={reload} />
          <LimitsForm key={JSON.stringify(r.limits)} limits={r.limits} onSaved={reload} />
          <PricingForm key={JSON.stringify(r.pricing)} pricing={r.pricing} onSaved={reload} />
        </>
      )}
    </>
  );
}

export default function UsagePage() {
  return (
    <AppShell>
      <Usage />
    </AppShell>
  );
}
