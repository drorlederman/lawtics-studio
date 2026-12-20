'use client';

import { useEffect, useRef, useState } from 'react';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { ACCEPT, STATUS_LABELS, formatSize } from '@/lib/documents';
import { buildStyleProfile, deleteSample, uploadSample, watchProfile, watchSamples, type StyleProfile, type StyleSample } from '@/lib/style';
import { errorMessage } from '@/lib/types';

function Style() {
  const { user } = useAuth();
  const [samples, setSamples] = useState<StyleSample[] | null>(null);
  const [profile, setProfile] = useState<StyleProfile | null>(null);
  const [uploads, setUploads] = useState<{ key: string; name: string; pct: number; error?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => (user ? watchSamples(user.uid, setSamples, (e) => setError(errorMessage(e))) : undefined), [user]);
  useEffect(() => (user ? watchProfile(user.uid, setProfile, (e) => setError(errorMessage(e))) : undefined), [user]);
  if (!user) return null;
  const uid = user.uid;

  async function onFiles(files: File[]) {
    const batch = files.map((f, i) => ({ key: `${Date.now()}-${i}`, name: f.name, pct: 0 }));
    setUploads((u) => [...u, ...batch]);
    await Promise.all(
      files.map(async (f, i) => {
        const key = batch[i].key;
        try {
          await uploadSample(uid, f, (pct) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, pct } : x))));
          setUploads((u) => u.filter((x) => x.key !== key));
        } catch (e) {
          setUploads((u) => u.map((x) => (x.key === key ? { ...x, error: errorMessage(e) } : x)));
        }
      }),
    );
  }

  async function onBuild() {
    setBusy(true);
    setError('');
    try {
      await buildStyleProfile({});
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const ready = samples?.filter((s) => s.status === 'ready').length ?? 0;

  return (
    <div className="stack">
      <header>
        <h1>סגנון הכתיבה שלי</h1>
        <p className="muted">
          העלו מסמכים שכתבתם. המערכת מנתחת את המבנה, אורך המשפטים, הביטויים החוזרים ואופן ההפניה לפסיקה, ומצרפת את הפרופיל לכל
          טיוטה שתבקשו. המסמכים נשארים פרטיים לכם בלבד, ואין אימון של מודל.
        </p>
      </header>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="card upload-bar">
        <button className="btn" onClick={() => input.current?.click()}>
          העלאת מסמכים שכתבתי
        </button>
        <button className="btn btn-secondary" disabled={busy || ready === 0} onClick={() => void onBuild()}>
          {busy ? 'מנתח…' : profile ? 'עדכון הפרופיל' : 'בניית פרופיל'}
        </button>
        <span className="muted small">מומלץ 3 עד 10 מסמכים מסוגים שונים.</span>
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
      {samples && samples.length > 0 && (
        <ul className="doc-list">
          {samples.map((s) => (
            <li key={s.id} className="doc-row">
              <div className="doc-main">
                <div className="doc-title">{s.name}</div>
                <div className="doc-meta">
                  <span>{formatSize(s.size)}</span>
                  <span className={`status status-${s.status}`}>{STATUS_LABELS[s.status] ?? s.status}</span>
                </div>
              </div>
              <div className="doc-actions">
                <button className="btn btn-danger btn-sm" onClick={() => confirm(`למחוק את "${s.name}"?`) && void deleteSample(uid, s.id).catch((e) => setError(errorMessage(e)))}>
                  מחיקה
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {profile && (
        <section className="card stack">
          <h2>הפרופיל שלך</h2>
          <p className="muted small">
            נבנה מ-{profile.sampleCount} מסמכים{profile.updatedAt ? `, עודכן ${profile.updatedAt.toDate().toLocaleDateString('he-IL')}` : ''}
          </p>
          <p>{profile.summary}</p>
          <dl className="profile-grid">
            <dt>מבנה</dt>
            <dd>{profile.structure}</dd>
            <dt>משפטים ופסקאות</dt>
            <dd>{profile.sentences}</dd>
            <dt>הפניות</dt>
            <dd>{profile.citations}</dd>
            <dt>טון</dt>
            <dd>{profile.tone}</dd>
            {profile.phrases.length > 0 && (
              <>
                <dt>ביטויים אופייניים</dt>
                <dd>{profile.phrases.join(' · ')}</dd>
              </>
            )}
            {profile.avoid.length > 0 && (
              <>
                <dt>נמנע מ</dt>
                <dd>{profile.avoid.join(' · ')}</dd>
              </>
            )}
          </dl>
          {profile.excerpts.length > 0 && (
            <>
              <h3>קטעים מייצגים</h3>
              {profile.excerpts.map((x, i) => (
                <blockquote key={i} className="excerpt">
                  {x}
                </blockquote>
              ))}
            </>
          )}
        </section>
      )}
    </div>
  );
}

export default function StylePage() {
  return (
    <AppShell>
      <Style />
    </AppShell>
  );
}
