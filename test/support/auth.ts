// Signs a real token for a user made by the factories, without going through login.
import { createHmac } from 'node:crypto';
import type { App } from '../../src/app.js';
import { claimsFor, type Role } from '../../src/modules/auth/tokens.js';

export function tokenFor(
  app: App,
  user: { id: string; role: Role; readOnly: boolean },
  ids: { riderId?: string | null; restaurantId?: string | null } = {},
): string {
  return app.jwt.sign(claimsFor(user, ids));
}

/**
 * Builds an HS256 JWT by hand: base64url(header) . base64url(payload) . HMAC-SHA256 of
 * those two parts. Lets tests make tokens with another secret or an expiry in the past.
 */
export function handMadeJwt(secret: string, payload: Record<string, unknown>): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}`;
  const signature = createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

/** The Authorization header for a token, ready to pass to app.inject(). */
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
