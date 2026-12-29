// What goes inside a token, and how it becomes `request.user`.
//
// A JWT is `header.payload.signature`. The payload is readable by anyone (it is only
// base64), so it holds ids and the role, never a secret. The signature is an HMAC of the
// first two parts with JWT_SECRET: changing one character of the payload breaks it.

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

/** The payload we sign. snake_case, like all our JSON. */
export interface TokenClaims {
  sub: string; // the user id ("subject" is the standard JWT name for it)
  role: Role;
  rider_id: string | null; // set for riders, so /api/riders/:id can be checked without a query
  restaurant_id: string | null; // set for restaurant owners
  read_only: boolean; // true for the public admin login
  demo?: true; // only in tokens of a website demo (src/modules/demo)
}

/** What route code reads as `request.user`: the same facts in camelCase. */
export interface AuthUser {
  userId: string;
  role: Role;
  riderId: string | null;
  restaurantId: string | null;
  readOnly: boolean;
  /** From a website demo: gets a smaller share of the day's AI requests. */
  demo?: boolean;
}

// Tells @fastify/jwt the shape of our payload and user, so request.user is typed.
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: TokenClaims;
    user: AuthUser;
  }
}

export function claimsFor(
  user: { id: string; role: Role; readOnly: boolean },
  ids: { riderId?: string | null; restaurantId?: string | null } = {},
): TokenClaims {
  return {
    sub: user.id,
    role: user.role,
    rider_id: ids.riderId ?? null,
    restaurant_id: ids.restaurantId ?? null,
    read_only: user.readOnly,
  };
}

/** Called by @fastify/jwt after a token is verified; its result becomes request.user. */
export function formatUser(claims: TokenClaims): AuthUser {
  return {
    userId: claims.sub,
    role: claims.role,
    riderId: claims.rider_id ?? null,
    restaurantId: claims.restaurant_id ?? null,
    readOnly: claims.read_only === true,
    demo: claims.demo === true,
  };
}
