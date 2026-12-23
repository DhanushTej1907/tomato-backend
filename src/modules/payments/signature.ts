// Signing and checking the payment provider's X-Signature header. Plain functions with no
// database, so they are easy to test and the mock provider (scripts/pay.ts) can reuse
// signPayload().
//
// Header format (docs/BRIEF.md): X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../lib/errors.js';

/** How far the signed time may be from our clock, in seconds, either way. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type SignatureFailure = 'missing' | 'malformed' | 'timestamp_out_of_range' | 'mismatch';

// The HMAC covers the timestamp too, so an attacker cannot take an old signed event and
// give it a fresh `t`: changing `t` breaks the signature.
function hmac(secret: string, t: string, rawBody: Buffer | string): Buffer {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();
}

/** The X-Signature value for these exact bytes at time `t` (unix seconds). */
export function signPayload(secret: string, rawBody: Buffer | string, t: number): string {
  return `t=${t},v1=${hmac(secret, String(t), rawBody).toString('hex')}`;
}

function fail(reason: SignatureFailure, message: string): never {
  throw new AppError(400, 'INVALID_SIGNATURE', message, { reason });
}

export interface VerifyArgs {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  /** Our clock, in unix seconds. A parameter so tests can set it. */
  nowSeconds: number;
}

/**
 * Throws 400 INVALID_SIGNATURE unless the header is a valid, recent signature of exactly
 * these bytes. It runs before the body is parsed: we never act on bytes we have not verified.
 *
 * The time comes from the server clock, not the database's (CLAUDE.md rule 6 is about
 * offer expiry). This check must finish before we touch the database at all.
 */
export function verifySignature({ header, rawBody, secret, nowSeconds }: VerifyArgs): void {
  if (!header || header.trim() === '') {
    fail('missing', 'The X-Signature header is missing');
  }

  // "t=123,v1=abc" -> pairs. Unknown keys are ignored; there may be several v1 values
  // (a provider rotating its secret signs with both), and any one of them may match.
  let t: string | undefined;
  const v1s: string[] = [];
  for (const part of header.split(',')) {
    const [key, value, ...rest] = part.trim().split('=');
    if (value === undefined || rest.length > 0) continue;
    if (key === 't') t = value;
    if (key === 'v1') v1s.push(value);
  }
  const signatures = v1s.filter((v) => /^[0-9a-f]{64}$/i.test(v));
  if (t === undefined || !/^\d+$/.test(t) || signatures.length === 0) {
    fail('malformed', 'X-Signature must look like t=<unix seconds>,v1=<64 hex characters>');
  }

  // Without this, a captured request could be replayed forever. With it, a replay works
  // for 5 minutes at most, and within that window the event id check stops it.
  if (Math.abs(nowSeconds - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) {
    fail('timestamp_out_of_range', `The signature timestamp is more than ${SIGNATURE_TOLERANCE_SECONDS} s from now`);
  }

  // timingSafeEqual takes the same time whether the first or the last byte differs, so an
  // attacker cannot guess the right signature one byte at a time by timing our answers.
  // Both buffers are 32 bytes: the regex above fixed the hex length at 64.
  const expected = hmac(secret, t, rawBody);
  const matches = signatures.some((v) => timingSafeEqual(expected, Buffer.from(v, 'hex')));
  if (!matches) {
    fail('mismatch', 'The signature does not match the body');
  }
}
