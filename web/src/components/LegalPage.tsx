import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from './Logo';

/** מעטפת לדפים ציבוריים (אבטחה, פרטיות), נגישה גם בלי כניסה */
export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <div className="legal">
      <header className="legal-top">
        <Link href="/" aria-label="Lawtics Studio, לדף הבית">
          <Logo />
        </Link>
        <nav className="legal-nav" aria-label="מידע">
          <Link href="/security">אבטחה ודיסקרטיות</Link>
          <Link href="/privacy">מדיניות פרטיות</Link>
          <Link href="/login">כניסה</Link>
        </nav>
      </header>
      <main className="legal-body">
        <h1>{title}</h1>
        <p className="muted small">עודכן לאחרונה: {updated}</p>
        {children}
      </main>
      <footer className="legal-foot muted small">
        © {new Date().getFullYear()} לוטיקס בע&quot;מ ·{' '}
        <a href="mailto:info@lawtics.co.il" dir="ltr">
          info@lawtics.co.il
        </a>
      </footer>
    </div>
  );
}

export function LegalLinks() {
  return (
    <span className="legal-links">
      <Link href="/security">אבטחה ודיסקרטיות</Link>
      <span aria-hidden="true">·</span>
      <Link href="/privacy">פרטיות</Link>
    </span>
  );
}
