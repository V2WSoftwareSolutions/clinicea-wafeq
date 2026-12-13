import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, restoreSession, setAccessToken, setLoggedOutHandler } from './api';

export interface Me {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
  memberships: { tenantId: string; role: 'TENANT_ADMIN' | 'SUPPORT' }[];
}

interface AuthState {
  me: Me | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  canConfigure: (tenantId: string) => boolean;
  isAdminSomewhere: boolean;
  /** Member of at least one clinic: may see clinic records (bills, payments, reconciliation). */
  seesClinicData: boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const loadMe = useCallback(async () => setMe(await api<Me>('/api/auth/me')), []);

  useEffect(() => {
    setLoggedOutHandler(() => setMe(null));
    restoreSession()
      .then((ok) => (ok ? loadMe() : undefined))
      .catch(() => undefined)
      .finally(() => setLoading(false));
  }, [loadMe]);

  const value = useMemo<AuthState>(
    () => ({
      me,
      loading,
      async login(email, password) {
        const r = await api<{ accessToken: string }>('/api/auth/login', { method: 'POST', body: { email, password } });
        setAccessToken(r.accessToken);
        await loadMe();
      },
      async logout() {
        await api('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
        setAccessToken(null);
        setMe(null);
      },
      // A Super Admin configures every clinic but sees a clinic's data only as a member of it.
      canConfigure: (tenantId) => !!me && (me.isSuperAdmin || me.memberships.some((m) => m.tenantId === tenantId && m.role === 'TENANT_ADMIN')),
      isAdminSomewhere: !!me && me.memberships.some((m) => m.role === 'TENANT_ADMIN'),
      seesClinicData: !!me && me.memberships.length > 0,
    }),
    [me, loading, loadMe],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth outside AuthProvider');
  return c;
}
