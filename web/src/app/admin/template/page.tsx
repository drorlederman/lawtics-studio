'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import {
  DEFAULT_TEMPLATE,
  FONTS,
  MAX_LOGO_BYTES,
  downloadBase64,
  fileToBase64,
  loadTemplate,
  previewOrgTemplate,
  setOrgTemplate,
  type DocTemplate,
} from '@/lib/template';
import { errorMessage } from '@/lib/types';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const ALIGN_LABELS = { start: 'ימין', center: 'מרכז', end: 'שמאל' } as const;

function TemplateEditor() {
  const { currentOrg } = useAuth();
  const orgId = currentOrg?.orgId;
  const [t, setT] = useState<DocTemplate | null>(null);
  const [custom, setCustom] = useState(false);
  const [busy, setBusy] = useState<'' | 'save' | 'preview' | 'reset'>('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!orgId) return;
    loadTemplate(orgId)
      .then((r) => {
        setT(r.template);
        setCustom(r.custom);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [orgId]);

  if (currentOrg?.role !== 'admin') return <p className="error">העמוד זמין למנהלי ארגון בלבד.</p>;
  if (!t || !orgId) return <p className="muted">{error || 'טוען…'}</p>;

  const set = (patch: Partial<DocTemplate>) => setT({ ...t, ...patch });
  const setHeader = (patch: Partial<DocTemplate['header']>) => setT({ ...t, header: { ...t.header, ...patch } });
  const setFooter = (patch: Partial<DocTemplate['footer']>) => setT({ ...t, footer: { ...t.footer, ...patch } });

  async function run(kind: 'save' | 'preview' | 'reset', fn: () => Promise<void>) {
    setBusy(kind);
    setMsg('');
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy('');
    }
  }

  async function onLogo(file: File | undefined) {
    if (!file) return;
    setError('');
    if (!['image/png', 'image/jpeg'].includes(file.type)) return setError('הלוגו צריך להיות PNG או JPEG.');
    if (file.size > MAX_LOGO_BYTES) return setError('הלוגו גדול מדי. עד 300KB.');
    const data = await fileToBase64(file);
    setHeader({ logo: { data, contentType: file.type as 'image/png' | 'image/jpeg', widthMm: t?.header.logo?.widthMm ?? 40 } });
  }

  const onSave = (e: FormEvent) => {
    e.preventDefault();
    void run('save', async () => {
      await setOrgTemplate({ orgId, template: t });
      setCustom(true);
      setMsg('התבנית נשמרה. כל טיוטה חדשה תיווצר לפיה.');
    });
  };

  return (
    <form className="stack" onSubmit={onSave}>
      <section className="card" aria-labelledby="font-h">
        <h2 id="font-h">גופן ועימוד</h2>
        <div className="row">
          <label className="field">
            <span>גופן</span>
            <select value={t.font} onChange={(e) => set({ font: e.target.value as DocTemplate['font'] })}>
              {FONTS.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>גודל</span>
            <select value={t.fontSize} onChange={(e) => set({ fontSize: Number(e.target.value) })}>
              {[10, 11, 12, 13, 14, 16].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>ריווח שורות</span>
            <select value={t.lineSpacing} onChange={(e) => set({ lineSpacing: Number(e.target.value) as DocTemplate['lineSpacing'] })}>
              {[1, 1.15, 1.5, 2].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>שוליים (מ&quot;מ)</span>
            <input type="number" min={10} max={40} step={0.1} dir="ltr" value={t.marginMm} onChange={(e) => set({ marginMm: Number(e.target.value) })} />
          </label>
          <label className="field">
            <span>מספור סעיפים</span>
            <select value={t.numbering} onChange={(e) => set({ numbering: e.target.value as DocTemplate['numbering'] })}>
              <option value="decimal">1. 2. 3.</option>
              <option value="hebrew">א. ב. ג.</option>
            </select>
          </label>
        </div>
      </section>

      <section className="card" aria-labelledby="head-h">
        <h2 id="head-h">נייר מכתבים (כותרת עליונה)</h2>
        <p className="muted small" style={{ margin: 0 }}>
          מופיע בראש כל עמוד. השורה הראשונה מודגשת. השאירו ריק אם מדפיסים על נייר מכתבים מודפס.
        </p>
        <label className="field">
          <span>שורות (שורה לכל פרט: שם המשרד, כתובת, טלפון, מייל)</span>
          <textarea
            rows={4}
            value={t.header.lines.join('\n')}
            onChange={(e) => setHeader({ lines: e.target.value.split('\n').slice(0, 6) })}
            placeholder={'משרד עורכי דין לדוגמה\nרחוב הדוגמה 1, תל אביב\nטל׳ 03-0000000'}
          />
        </label>
        <div className="row">
          <label className="field">
            <span>יישור</span>
            <select value={t.header.align} onChange={(e) => setHeader({ align: e.target.value as DocTemplate['header']['align'] })}>
              {(Object.keys(ALIGN_LABELS) as (keyof typeof ALIGN_LABELS)[]).map((a) => (
                <option key={a} value={a}>
                  {ALIGN_LABELS[a]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>לוגו (PNG או JPEG, עד 300KB)</span>
            <input type="file" accept="image/png,image/jpeg" onChange={(e) => void onLogo(e.target.files?.[0])} />
          </label>
          {t.header.logo && (
            <label className="field">
              <span>רוחב הלוגו (מ&quot;מ)</span>
              <input
                type="number"
                min={10}
                max={120}
                dir="ltr"
                value={t.header.logo.widthMm}
                onChange={(e) => setHeader({ logo: { ...t.header.logo!, widthMm: Number(e.target.value) } })}
              />
            </label>
          )}
        </div>
        {t.header.logo && (
          <div className="row" style={{ alignItems: 'center' }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- תצוגה מקדימה של קובץ מקומי */}
            <img className="template-logo" src={`data:${t.header.logo.contentType};base64,${t.header.logo.data}`} alt="הלוגו שנבחר" />
            <button type="button" className="link-btn" onClick={() => setHeader({ logo: null })}>
              הסרת הלוגו
            </button>
          </div>
        )}
        <label className="check">
          <input type="checkbox" checked={t.header.rule} onChange={(e) => setHeader({ rule: e.target.checked })} />
          קו מפריד מתחת לכותרת
        </label>
      </section>

      <section className="card" aria-labelledby="foot-h">
        <h2 id="foot-h">כותרת תחתונה</h2>
        <label className="field">
          <span>טקסט (לא חובה)</span>
          <input value={t.footer.text} maxLength={200} onChange={(e) => setFooter({ text: e.target.value })} placeholder="למשל: מסמך חסוי, חיסיון עו״ד-לקוח" />
        </label>
        <label className="check">
          <input type="checkbox" checked={t.footer.pageNumbers} onChange={(e) => setFooter({ pageNumbers: e.target.checked })} />
          &quot;עמוד X מתוך Y&quot;
        </label>
      </section>

      <div className="row" style={{ alignItems: 'center' }}>
        <button className="btn" disabled={!!busy}>
          {busy === 'save' ? 'שומר…' : 'שמירה'}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!!busy}
          onClick={() =>
            void run('preview', async () => {
              const { base64 } = await previewOrgTemplate({ orgId, template: t });
              downloadBase64(base64, 'תבנית-לדוגמה.docx', DOCX);
            })
          }
        >
          {busy === 'preview' ? 'מכין…' : 'הורדת מסמך לדוגמה'}
        </button>
        {custom && (
          <button
            type="button"
            className="link-btn"
            disabled={!!busy}
            onClick={() =>
              void run('reset', async () => {
                await setOrgTemplate({ orgId, template: null });
                setT(DEFAULT_TEMPLATE);
                setCustom(false);
                setMsg('חזרנו לתבנית ברירת המחדל.');
              })
            }
          >
            חזרה לברירת המחדל
          </button>
        )}
      </div>
      {msg && <p className="success" role="status">{msg}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>
  );
}

export default function TemplatePage() {
  return (
    <AppShell>
      <header className="stack" style={{ gap: 6 }}>
        <h1>תבנית מסמכים</h1>
        <p className="muted" style={{ margin: 0 }}>
          כך ייראה כל קובץ Word שהמערכת מפיקה לארגון: גופן, ריווח, מספור, נייר מכתבים ולוגו. מסמך לדוגמה מאפשר לבדוק לפני
          השמירה.
        </p>
      </header>
      <TemplateEditor />
    </AppShell>
  );
}
