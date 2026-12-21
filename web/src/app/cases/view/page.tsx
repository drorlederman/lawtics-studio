'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { doc, getDoc } from 'firebase/firestore';
import { AppShell } from '@/components/AppShell';
import { CaseDetails, DeadlineBadge } from '@/components/case/CaseDetails';
import { Documents } from '@/components/case/Documents';
import { Editing } from '@/components/case/Editing';
import { recordAccess } from '@/lib/audit';
import { Sharing } from '@/components/case/Sharing';
import { Timeline } from '@/components/case/Timeline';
import { Drafting } from '@/components/case/Drafting';
import { CaseLawTab } from '@/components/case/CaseLawTab';
import { Booklets } from '@/components/case/Booklets';
import { useAuth } from '@/lib/auth';
import { getCase } from '@/lib/cases';
import { firebase } from '@/lib/firebase';
import { CASE_ROLE_LABELS, CASE_TYPE_LABELS, TRACK_LABELS, errorMessage, type CaseDoc } from '@/lib/types';

type Tab = 'documents' | 'drafts' | 'editing' | 'annexes' | 'caselaw' | 'timeline' | 'details' | 'sharing';

function CaseView() {
  const params = useSearchParams();
  const router = useRouter();
  const id = params.get('id');
  const tabParam = params.get('tab') as Tab | null;
  const srcParam = params.get('src') ?? undefined;
  const { user, currentOrg } = useAuth();
  const [c, setC] = useState<CaseDoc | null | undefined>(undefined);
  const [clientName, setClientName] = useState<string>();
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id || !user || !currentOrg) return;
    getCase(currentOrg.orgId, id, user.uid)
      .then(setC)
      .catch((e) => {
        setError(errorMessage(e));
        setC(null);
      });
  }, [id, user, currentOrg]);

  // בטלפון הלשוניות נגללות: הלשונית הפעילה תמיד בתצוגה
  const tabParamKey = tabParam ?? '';
  useEffect(() => {
    document.querySelector('.tabs .tab[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tabParamKey, c?.id]);

  // צפייה בתיק נרשמת ביומן (השרת מאחד צפיות חוזרות)
  useEffect(() => {
    if (c?.id) void recordAccess(c.orgId, c.id, 'case.viewed').catch(() => undefined);
  }, [c?.orgId, c?.id]);

  // שם הלקוח גלוי רק לשותפים ומנהלים (כללי האבטחה); לאחרים פשוט לא מוצג
  useEffect(() => {
    if (!c?.clientId) return;
    let alive = true;
    getDoc(doc(firebase().db, 'orgs', c.orgId, 'clients', c.clientId))
      .then((s) => alive && s.exists() && setClientName(s.get('name') as string))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [c?.orgId, c?.clientId]);

  if (c === undefined) return <p className="muted">טוען…</p>;
  if (!c)
    return (
      <div className="card empty">
        <h2>התיק לא נמצא או שאין לך גישה אליו</h2>
        {error && <p className="muted">{error}</p>}
        <Link href="/cases">חזרה לתיקים</Link>
      </div>
    );

  const canShare = c.myRole === 'owner' && (currentOrg?.role === 'admin' || currentOrg?.role === 'partner');
  const tabs: { id: Tab; label: string }[] = [
    { id: 'documents', label: 'מסמכים' },
    { id: 'drafts', label: 'ניסוח' },
    { id: 'editing', label: 'עריכה' },
    { id: 'annexes', label: 'נספחים' },
    { id: 'caselaw', label: 'פסיקה' },
    { id: 'timeline', label: 'ציר זמן' },
    { id: 'details', label: 'פרטים ומועדים' },
    ...(canShare ? [{ id: 'sharing' as Tab, label: 'שיתוף' }] : []),
  ];
  const editFrom = (src: string) =>
    router.replace(`/cases/view?id=${encodeURIComponent(c.id)}&tab=editing&src=${encodeURIComponent(src)}`);
  const tab: Tab = tabs.some((t) => t.id === tabParam) ? (tabParam as Tab) : 'documents';
  const next = [...(c.deadlines ?? [])]
    .filter((d) => d.date >= new Date().toISOString().slice(0, 10))
    .sort((a, b) => a.date.localeCompare(b.date))[0];

  return (
    <>
      <nav className="crumbs" aria-label="מיקום">
        <Link href="/cases">תיקים</Link>
        <span aria-hidden="true">/</span>
        <span>{c.title}</span>
      </nav>
      <header className="case-header">
        <div className="case-header-main">
          <div className="case-tags">
            <span className={`tag tag-${c.track}`}>{TRACK_LABELS[c.track]}</span>
            <span className="tag tag-neutral">{CASE_TYPE_LABELS[c.caseType]}</span>
            {c.status === 'closed' && <span className="tag tag-neutral">סגור</span>}
          </div>
          <h1>{c.title}</h1>
          <p className="muted">
            {[c.caseNumber, c.court, clientName && `לקוח: ${clientName}`].filter(Boolean).join(' · ') ||
              'אין עדיין פרטי הליך'}
          </p>
        </div>
        <div className="case-header-side">
          {next && (
            <div className="next-deadline">
              <span className="muted small">המועד הקרוב</span>
              <strong>{next.title}</strong>
              <DeadlineBadge date={next.date} />
            </div>
          )}
          <span className="muted small">ההרשאה שלך: {CASE_ROLE_LABELS[c.myRole]}</span>
        </div>
      </header>

      <div className="tabs" role="tablist" aria-label="אזורי התיק">
        {tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className="tab"
            onClick={() => router.replace(`/cases/view?id=${encodeURIComponent(c.id)}&tab=${t.id}`)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div role="tabpanel">
        {tab === 'documents' && <Documents c={c} onEdit={(docId) => editFrom(`document:${docId}`)} />}
        {tab === 'drafts' && (
          <Drafting
            c={c}
            onCaseLaw={() => router.replace(`/cases/view?id=${encodeURIComponent(c.id)}&tab=caselaw`)}
            onEdit={(draftId) => editFrom(`draft:${draftId}`)}
          />
        )}
        {tab === 'editing' && <Editing key={srcParam ?? ''} c={c} initialSource={srcParam} />}
        {tab === 'annexes' && <Booklets c={c} />}
        {tab === 'caselaw' && <CaseLawTab c={c} />}
        {tab === 'timeline' && <Timeline c={c} />}
        {tab === 'details' && <CaseDetails c={c} clientName={clientName} onChange={(p) => setC({ ...c, ...p })} />}
        {tab === 'sharing' && canShare && <Sharing c={c} />}
      </div>
    </>
  );
}

export default function CaseViewPage() {
  return (
    <AppShell>
      <Suspense>
        <CaseView />
      </Suspense>
    </AppShell>
  );
}
