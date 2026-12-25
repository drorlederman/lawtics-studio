'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { onIdTokenChanged, signOut, type User } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { firebase } from './firebase';
import type { Membership, OrgRole, Track } from './types';

/** ניתוק אוטומטי אחרי חוסר פעילות (דקות). ארגון יכול להגדיר ערך קצר יותר. */
const DEFAULT_IDLE_MINUTES = 30;
const ORG_KEY = 'lawtics.currentOrg';

export type AuthStage =
  | 'loading'
  | 'signedOut'
  | 'unverifiedEmail' // מחובר, המייל לא אומת
  | 'needsMfa' // מחובר בלי גורם שני (טרם הוגדר אימות דו-שלבי)
  | 'ready';

interface AuthState {
  stage: AuthStage;
  user: User | null;
  platformAdmin: boolean;
  memberships: Membership[];
  currentOrg: Membership | null;
  setCurrentOrg: (orgId: string) => void;
  refreshMemberships: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

async function loadMemberships(uid: string): Promise<Membership[]> {
  const { db } = firebase();
  const userSnap = await getDoc(doc(db, 'users', uid));
  const orgIds: string[] = userSnap.exists() ? (userSnap.get('orgIds') ?? []) : [];
  const results = await Promise.all(
    orgIds.map(async (orgId) => {
      try {
        const [org, member] = await Promise.all([
          getDoc(doc(db, 'orgs', orgId)),
          getDoc(doc(db, 'orgs', orgId, 'members', uid)),
        ]);
        if (!org.exists() || !member.exists() || member.get('status') !== 'active') return null;
        return {
          orgId,
          orgName: org.get('name') as string,
          plan: (org.get('plan') as string | undefined) ?? null,
          role: member.get('role') as OrgRole,
          tracks: (org.get('tracks') ?? []) as Track[],
        } satisfies Membership;
      } catch {
        // משתמש מושעה מקבל permission-denied על הארגון
        return null;
      }
    }),
  );
  return results.filter((m): m is Membership => m !== null);
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [stage, setStage] = useState<AuthStage>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [platformAdmin, setPlatformAdmin] = useState(false);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [currentOrgId, setCurrentOrgId] = useState<string | null>(null);

  const refreshMemberships = useCallback(async () => {
    const u = firebase().auth.currentUser;
    if (!u) return;
    const list = await loadMemberships(u.uid);
    setMemberships(list);
    const saved = typeof window !== 'undefined' ? localStorage.getItem(ORG_KEY) : null;
    setCurrentOrgId((prev) => {
      const wanted = prev ?? saved;
      return list.find((m) => m.orgId === wanted)?.orgId ?? list[0]?.orgId ?? null;
    });
  }, []);

  useEffect(() => {
    const { auth } = firebase();
    return onIdTokenChanged(auth, async (u) => {
      setUser(u);
      if (!u) {
        setStage('signedOut');
        setMemberships([]);
        setPlatformAdmin(false);
        return;
      }
      if (!u.emailVerified) {
        setStage('unverifiedEmail');
        return;
      }
      const token = await u.getIdTokenResult();
      setPlatformAdmin(token.claims.platformAdmin === true);
      if (!token.signInSecondFactor) {
        setStage('needsMfa');
        return;
      }
      await refreshMemberships();
      setStage('ready');
    });
  }, [refreshMemberships]);

  const logout = useCallback(async () => {
    await signOut(firebase().auth);
  }, []);

  // ניתוק אחרי חוסר פעילות
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!user) return;
    const minutes = DEFAULT_IDLE_MINUTES;
    const reset = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void signOut(firebase().auth);
      }, minutes * 60 * 1000);
    };
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll', 'visibilitychange'] as const;
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      events.forEach((e) => window.removeEventListener(e, reset));
      if (timer.current) clearTimeout(timer.current);
    };
  }, [user]);

  const setCurrentOrg = useCallback((orgId: string) => {
    setCurrentOrgId(orgId);
    localStorage.setItem(ORG_KEY, orgId);
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      stage,
      user,
      platformAdmin,
      memberships,
      currentOrg: memberships.find((m) => m.orgId === currentOrgId) ?? null,
      setCurrentOrg,
      refreshMemberships,
      logout,
    }),
    [stage, user, platformAdmin, memberships, currentOrgId, setCurrentOrg, refreshMemberships, logout],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
