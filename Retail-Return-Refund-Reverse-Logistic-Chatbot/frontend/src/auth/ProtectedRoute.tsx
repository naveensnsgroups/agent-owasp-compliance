import { useEffect, type ReactNode } from 'react';
import type { PortalRole } from '../types/portal';
import { ROLE_ROUTES } from './roles';
import { usePortalAuth } from './AuthContext';

interface ProtectedRouteProps {
  allowedRole: PortalRole;
  onNavigate: (path: string) => void;
  children: ReactNode;
}

export function ProtectedRoute({ allowedRole, onNavigate, children }: ProtectedRouteProps) {
  const { isAuthenticated, user } = usePortalAuth();

  useEffect(() => {
    if (!isAuthenticated || !user) {
      onNavigate('/login');
      return;
    }
    if (user.role !== allowedRole) {
      onNavigate(ROLE_ROUTES[user.role]);
    }
  }, [isAuthenticated, user, allowedRole, onNavigate]);

  if (!isAuthenticated || !user || user.role !== allowedRole) {
    return null;
  }

  return <>{children}</>;
}
