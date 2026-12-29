// Who is calling? The IP address the rate limiter uses for requests without a login.
//
// On Render a request comes caller -> Cloudflare -> Render -> us, so the connection's own
// address is Render's proxy, and the caller's address arrives in a header:
//   X-Forwarded-For   not safe: Cloudflare adds to what the caller sent, so the first address
//                     in it can be made up.
//   CF-Connecting-IP  safe behind Cloudflare: Cloudflare writes it, and answers 403 itself to
//                     a caller who sends one.
// Anywhere else (a laptop, tests) nobody checks these headers, so both are ignored.
import { isIP, isIPv4 } from 'node:net';
import type { FastifyRequest } from 'fastify';

export function clientIp(request: FastifyRequest, behindRender: boolean): string {
  const header = request.headers['cf-connecting-ip'];
  if (behindRender && typeof header === 'string' && isIP(header) !== 0) return normalizeIp(header);
  // request.ip is the address of the connection itself, because app.ts sets trustProxy: false.
  // If Render ever stops sending the header, all callers without a login share one limit.
  return normalizeIp(request.ip);
}

/**
 * One name per caller. IPv4 stays as it is. IPv6 is cut to its first 64 bits: a home
 * connection owns every address in such a block and could use a new one for each request.
 */
export function normalizeIp(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // An IPv4 address written as IPv6, such as ::ffff:203.0.113.7.
  const v4 = ip.slice(ip.lastIndexOf(':') + 1);
  if (ip.toLowerCase().startsWith('::ffff:') && isIPv4(v4)) return v4;

  // "::" stands for as many zero groups as are missing. Write them out, then keep four of eight.
  const [left = '', right = ''] = ip.split('%')[0]!.split('::');
  const before = left.split(':').filter(Boolean);
  const after = right.split(':').filter(Boolean);
  // Only the last group can hold a dotted IPv4 part; it takes the room of two groups.
  const afterSize = after.length + (after.at(-1)?.includes('.') ? 1 : 0);
  const zeros = ip.includes('::') ? Array<string>(Math.max(0, 8 - before.length - afterSize)).fill('0') : [];
  const groups = [...before, ...zeros, ...after].slice(0, 4);
  // parseInt drops leading zeros, so 0db8 and db8 are the same.
  return `${groups.map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}
