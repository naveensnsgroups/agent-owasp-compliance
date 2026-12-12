import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import type { AuthSession, PortalRole, PortalUser } from '../types/portal';
import { ROLE_ROUTES } from './roles';
import {
  clearStoredSession,
  getStoredSession,
  portalLoginRequest,
  registerUnauthorizedHandler,
  saveStoredSession,
} from '../services/portalApi';

interface AuthContextValue {
  user: PortalUser | null;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  login: (email: string, password: string) => Promise<PortalUser>;
  logout: () => void;
  getHomeRoute: (role?: PortalRole) => string;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthProviderProps {
  children: ReactNode;
  onNavigate: (path: string) => void;
}

export function AuthProvider({ children, onNavigate }: AuthProviderProps) {
  const [session, setSession] = useState<AuthSession | null>(() => getStoredSession());
  const [isLoading, setIsLoading] = useState(false);

  const logout = useCallback(() => {
    clearStoredSession();
    setSession(null);
    onNavigate('/login');
  }, [onNavigate]);

  useEffect(() => {
    registerUnauthorizedHandler(() => {
      clearStoredSession();
      setSession(null);
      onNavigate('/login');
    });
  }, [onNavigate]);

  const login = useCallback(async (email: string, password: string): Promise<PortalUser> => {
    setIsLoading(true);
    try {
      const nextSession = await portalLoginRequest(email, password);
      saveStoredSession(nextSession);
      setSession(nextSession);
      return nextSession.user;
    } finally {
      setIsLoading(false);
    }
  }, []);

  const getHomeRoute = useCallback(
    (role?: PortalRole) => ROLE_ROUTES[role ?? session?.user.role ?? 'delivery_agent'],
    [session?.user.role]
  );

  return (
    <AuthContext.Provider
      value={{
        user: session?.user ?? null,
        token: session?.token ?? null,
        isAuthenticated: Boolean(session?.token && session?.user),
        isLoading,
        login,
        logout,
        getHomeRoute,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function usePortalAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('usePortalAuth must be used inside AuthProvider');
  }
  return ctx;
}
