import type { ReactNode } from 'react';
import { LegalLinks } from './LegalPage';
import { Logo } from './Logo';

const TRACKS = [
  { title: 'שיפוטי', text: 'החלטות, הכרעות דין וגזרי דין בסגנון של השופט' },
  { title: 'עריכת דין פרטית', text: 'כתבי טענות, חוות דעת ועתירות, לפי תיק ולקוח' },
  { title: 'תביעה משטרתית', text: 'כתבי אישום, בקשות מעצר ועררים' },
];

export function AuthCard({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div className="auth-split">
      <aside className="auth-brand" aria-label="על Lawtics Studio">
        <Logo size="lg" />
        <div className="auth-brand-body">
          <p className="auth-tagline">ניסוח משפטי מדויק, בשפה שלך.</p>
          <p className="auth-lead">
            ניהול תיקים, ספריית דוגמאות וטיוטות שמבוססות על המסמכים שלך, עם חומות סיניות בין תיקים.
          </p>
          <ul className="auth-tracks">
            {TRACKS.map((t) => (
              <li key={t.title}>
                <span className="auth-track-dot" aria-hidden="true" />
                <div>
                  <strong>{t.title}</strong>
                  <span>{t.text}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="auth-foot">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" />
            <path d="M9 12l2 2 4-4" />
          </svg>
          אימות דו-שלבי חובה · הנתונים נשמרים בישראל · השימוש דיסקרטי
        </p>
      </aside>
      <main className="auth-main">
        <div className="auth-card">
          <div className="auth-logo">
            <Logo dark />
          </div>
          <div className="auth-head">
            <h1>{title}</h1>
            {subtitle && <p className="muted">{subtitle}</p>}
          </div>
          {children}
          <p className="auth-legal muted small">
            <LegalLinks />
          </p>
        </div>
      </main>
    </div>
  );
}
