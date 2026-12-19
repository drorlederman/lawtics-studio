'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { useAuth } from '@/lib/auth';
import { call } from '@/lib/firebase';
import {
  CASE_TYPE_LABELS,
  LEGAL_FIELDS,
  TRACK_LABELS,
  errorMessage,
  type CaseType,
  type Track,
} from '@/lib/types';

interface CreateCaseReq {
  orgId: string;
  title: string;
  track: Track;
  caseType: CaseType;
  field?: string;
  tags: string[];
  caseNumber?: string;
  court?: string;
  judge?: string;
  parties: { name: string; role: string }[];
}
const createCase = call<CreateCaseReq, { caseId: string }>('createCase');

function NewCaseForm() {
  const { currentOrg } = useAuth();
  const router = useRouter();
  const tracks = currentOrg?.tracks.length ? currentOrg.tracks : (Object.keys(TRACK_LABELS) as Track[]);
  const [title, setTitle] = useState('');
  const [track, setTrack] = useState<Track>(tracks[0]);
  const [caseType, setCaseType] = useState<CaseType>('legal');
  const [field, setField] = useState('');
  const [caseNumber, setCaseNumber] = useState('');
  const [court, setCourt] = useState('');
  const [judge, setJudge] = useState('');
  const [tags, setTags] = useState('');
  const [parties, setParties] = useState([{ name: '', role: '' }]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (!currentOrg) return null;
  if (currentOrg.role !== 'admin' && currentOrg.role !== 'partner') {
    return <p className="error">רק שותף או מנהל ארגון יכולים לפתוח תיק.</p>;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const { caseId } = await createCase({
        orgId: currentOrg!.orgId,
        title: title.trim(),
        track,
        caseType,
        field: field || undefined,
        caseNumber: caseNumber.trim() || undefined,
        court: court.trim() || undefined,
        judge: judge.trim() || undefined,
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        parties: parties.filter((p) => p.name.trim()).map((p) => ({ name: p.name.trim(), role: p.role.trim() })),
      });
      router.push(`/cases/view?id=${encodeURIComponent(caseId)}`);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-header">
        <h1>תיק חדש</h1>
      </header>
      <form className="card form" onSubmit={onSubmit}>
        <label className="field">
          <span>שם התיק</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} placeholder="למשל: מדינת ישראל נ׳ פלוני" />
        </label>
        <div className="row">
          <label className="field">
            <span>נתיב</span>
            <select value={track} onChange={(e) => setTrack(e.target.value as Track)}>
              {tracks.map((t) => (
                <option key={t} value={t}>{TRACK_LABELS[t]}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>סוג תיק</span>
            <select value={caseType} onChange={(e) => setCaseType(e.target.value as CaseType)}>
              {(Object.keys(CASE_TYPE_LABELS) as CaseType[]).map((t) => (
                <option key={t} value={t}>{CASE_TYPE_LABELS[t]}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>תחום משפטי</span>
            <select value={field} onChange={(e) => setField(e.target.value)}>
              <option value="">לא נבחר</option>
              {LEGAL_FIELDS.map((f) => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="row">
          <label className="field">
            <span>מספר הליך</span>
            <input value={caseNumber} onChange={(e) => setCaseNumber(e.target.value)} />
          </label>
          <label className="field">
            <span>ערכאה</span>
            <input value={court} onChange={(e) => setCourt(e.target.value)} />
          </label>
          <label className="field">
            <span>שופט/ת</span>
            <input value={judge} onChange={(e) => setJudge(e.target.value)} />
          </label>
        </div>
        <fieldset className="form" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 500, marginBottom: 8 }}>צדדים</legend>
          {parties.map((p, i) => (
            <div className="row" key={i}>
              <label className="field">
                <span>שם</span>
                <input
                  value={p.name}
                  onChange={(e) => setParties((ps) => ps.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                />
              </label>
              <label className="field">
                <span>תפקיד בהליך</span>
                <input
                  value={p.role}
                  placeholder="תובע, נתבע, עורר, משיב…"
                  onChange={(e) => setParties((ps) => ps.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)))}
                />
              </label>
            </div>
          ))}
          <button type="button" className="btn btn-secondary" onClick={() => setParties((ps) => [...ps, { name: '', role: '' }])}>
            + צד נוסף
          </button>
        </fieldset>
        <label className="field">
          <span>תגיות (מופרדות בפסיק)</span>
          <input value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row">
          <button className="btn" disabled={busy}>פתיחת התיק</button>
        </div>
      </form>
    </>
  );
}

export default function NewCasePage() {
  return (
    <AppShell>
      <NewCaseForm />
    </AppShell>
  );
}
