'use client';

import Link from 'next/link';
import { LegalLinks } from './LegalPage';
import { usePathname } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useAuth } from '@/lib/auth';
import { ORG_ROLE_LABELS } from '@/lib/types';
import { Gate } from './Gate';
import { Logo } from './Logo';

const icons = {
  cases: <path d="M3 7h6l2 2h10v10H3z" />,
  draft: <path d="M4 20h4L19 9l-4-4L4 16z" />,
  library: <path d="M5 4h10l4 4v12H5z M9 12h6 M9 16h6" />,
  style: <path d="M12 3a9 9 0 1 0 0 18 M12 7v5l3 3" />,
  users: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20c1-4 4-6 7-6s6 2 7 6" />
    </>
  ),
  audit: <path d="M6 3h9l3 3v15H6z M9 9h6 M9 13h6 M9 17h4" />,
  chat: <path d="M4 5h16v11H9l-5 4z M8 9h8 M8 12h5" />,
  org: <path d="M4 20V8l8-4 8 4v12 M9 20v-6h6v6" />,
  clients: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M9 7V5h6v2" />
    </>
  ),
};

function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      {icons[name]}
    </svg>
  );
}

interface NavItem {
  href: string;
  label: string;
  icon: keyof typeof icons;
  soon?: boolean;
  show?: boolean;
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <Gate>
      <Shell>{children}</Shell>
    </Gate>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { user, currentOrg, memberships, setCurrentOrg, logout, platformAdmin } = useAuth();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  const items: NavItem[] = [
    { href: '/cases', label: 'תיקים', icon: 'cases' },
    {
      href: '/clients',
      label: 'לקוחות',
      icon: 'clients',
      show: currentOrg?.role === 'admin' || currentOrg?.role === 'partner',
    },

    { href: '/library', label: 'ספריית דוגמאות', icon: 'library' },
    { href: '/style', label: 'סגנון הכתיבה שלי', icon: 'style' },
    { href: '/messaging', label: 'עבודה בטלגרם', icon: 'chat' },
    { href: '/billing', label: 'התוכנית שלי', icon: 'library', show: currentOrg?.plan === 'trial' },
    { href: '/admin/members', label: 'משתמשים והרשאות', icon: 'users', show: currentOrg?.role === 'admin' },
    { href: '/admin/template', label: 'תבנית מסמכים', icon: 'library', show: currentOrg?.role === 'admin' },
    { href: '/admin/audit', label: 'יומן פעולות', icon: 'audit', show: currentOrg?.role === 'admin' },
    { href: '/admin/orgs', label: 'ניהול מערכת: ארגונים', icon: 'org', show: platformAdmin },
    { href: '/admin/users', label: 'ניהול מערכת: משתמשים', icon: 'users', show: platformAdmin },
    { href: '/admin/traffic', label: 'ניהול מערכת: פעילות ומכסות', icon: 'users', show: platformAdmin },
    { href: '/admin/usage', label: 'ניהול מערכת: שימוש ועלויות', icon: 'audit', show: platformAdmin },
  ];

  return (
    <div className="shell">
      <header className="topbar">
        <button className="icon-btn" aria-label="תפריט" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <Logo />
      </header>
      <nav className={`sidebar ${open ? 'open' : ''}`} aria-label="ניווט ראשי">
        <div className="sidebar-logo">
          <Logo />
        </div>
        {items
          .filter((i) => i.show !== false)
          .map((i) =>
            i.soon ? (
              <span key={i.href} className="nav-link disabled" aria-disabled="true" title="בשלב הבא">
                <Icon name={i.icon} />
                {i.label}
                <span className="soon">בקרוב</span>
              </span>
            ) : (
              <Link
                key={i.href}
                href={i.href}
                className={`nav-link ${pathname?.startsWith(i.href) ? 'active' : ''}`}
                onClick={() => setOpen(false)}
              >
                <Icon name={i.icon} />
                {i.label}
              </Link>
            ),
          )}
        <div className="sidebar-footer">
          {memberships.length > 1 ? (
            <label className="org-switch">
              <span className="sr-only">ארגון</span>
              <select value={currentOrg?.orgId ?? ''} onChange={(e) => setCurrentOrg(e.target.value)}>
                {memberships.map((m) => (
                  <option key={m.orgId} value={m.orgId}>
                    {m.orgName}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="user-chip">
            <span className="avatar" aria-hidden="true">
              {(user?.displayName || user?.email || '?').trim().charAt(0).toUpperCase()}
            </span>
            <div>
              <span className="user-name">{user?.displayName || user?.email}</span>
              {currentOrg && (
                <span className="user-org">
                  {currentOrg.orgName} · {ORG_ROLE_LABELS[currentOrg.role]}
                </span>
              )}
            </div>
          </div>
          <button className="link-btn" onClick={() => void logout()}>
            יציאה
          </button>
          <LegalLinks />
        </div>
      </nav>
      <main className="content">{children}</main>
    </div>
  );
}
