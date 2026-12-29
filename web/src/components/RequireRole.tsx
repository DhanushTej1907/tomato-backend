import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { canOpen, getSession, type Role } from '../api/session';

/** Shows a page only to its role. This guides visitors; the backend protects the data. */
export function RequireRole({ role, children }: { role: Role; children: ReactNode }) {
  return canOpen(getSession(), role) ? children : <Navigate to="/login" replace />;
}
