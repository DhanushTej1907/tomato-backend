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

/**
 * authenticate(), but the token may also come as ?token=, for the tracking stream only:
 * a browser's EventSource cannot set an Authorization header. The header wins if both are
 * sent. Other routes use authenticate(), so ?token= there is still a 401. app.ts hides the
 * value of ?token= from every log line.
 */
export async function authenticateWithQueryToken(request: FastifyRequest): Promise<void> {
  const { token } = request.query as { token?: unknown };
  if (!request.headers.authorization && typeof token === 'string' && token !== '') {
    // Copy it into the header, so the token is checked by exactly the same code as always.
    request.headers.authorization = `Bearer ${token}`;
  }
  await authenticate(request);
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
