// Checks that routes put in front of their handlers. Order of checks, and the answer:
//   no token or a bad one -> 401 UNAUTHORIZED
//   wrong role            -> 403 FORBIDDEN
//   someone else's id     -> 403 FORBIDDEN
//   read-only admin write -> 403 READ_ONLY_ADMIN
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../lib/errors.js';
import type { AuthUser, Role } from './tokens.js';

/**
 * Verifies the Bearer token and fills request.user. jwtVerify() recomputes the signature
 * with JWT_SECRET and checks the expiry; no database query is needed.
 */
export async function authenticate(request: FastifyRequest): Promise<void> {
  if (!request.headers.authorization) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing bearer token');
  }
  try {
    await request.jwtVerify();
  } catch {
    // One message for every failure (bad signature, expired, malformed). Telling an
    // attacker which part was wrong would only help them.
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
}

/** A preHandler that lets through only these roles. Use: `preHandler: requireRole('rider')`. */
export function requireRole(...roles: Role[]) {
  return async function checkRole(request: FastifyRequest): Promise<void> {
    await authenticate(request);
    if (!roles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', `This needs the role: ${roles.join(' or ')}`);
    }
  };
}

/** The :id in /api/riders/:id must be the caller's own rider id. */
export function assertOwnRider(user: AuthUser, riderId: string): void {
  if (user.role !== 'rider' || user.riderId !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'Not yours: this rider id is not in your token');
  }
}

/** The restaurant id must be the caller's own restaurant. */
export function assertOwnRestaurant(user: AuthUser, restaurantId: string): void {
  if (user.role !== 'restaurant' || user.restaurantId !== restaurantId) {
    throw new AppError(403, 'FORBIDDEN', 'Not yours: this restaurant id is not in your token');
  }
}

/** Refuses any change from the public, read-only admin login. Call it in every admin write. */
export function assertCanWrite(user: AuthUser): void {
  if (user.readOnly) {
    throw new AppError(403, 'READ_ONLY_ADMIN', 'This login is read-only and cannot change anything');
  }
}
