import type { PortalRole } from '../types/portal';

export const ROLE_ROUTES: Record<PortalRole, string> = {
  delivery_agent: '/delivery-agent',
  warehouse: '/warehouse',
  qc: '/qc',
  accountant: '/accountants',
  seller: '/seller',
};

export const ROLE_LABELS: Record<PortalRole, string> = {
  delivery_agent: 'Delivery Agent',
  warehouse: 'Warehouse',
  qc: 'QC Specialist',
  accountant: 'Accountant',
  seller: 'Seller',
};

export const PORTAL_PATHS = ['/login', ...Object.values(ROLE_ROUTES)];

export function isPortalPath(pathname: string): boolean {
  return PORTAL_PATHS.includes(pathname);
}
