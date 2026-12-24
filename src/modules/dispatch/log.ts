// Dispatch runs outside HTTP requests, so it has no request.log. startDispatch() hands it
// the app's logger. Before that (and in tests that never start dispatch) decisions are
// dropped and problems go to stderr, so a failure is never silent.
import type { FastifyBaseLogger } from 'fastify';

let logger: FastifyBaseLogger | null = null;

export function setDispatchLogger(log: FastifyBaseLogger | null): void {
  logger = log;
}

/** One dispatch decision: always with orderId and reason, plus riderId, round etc. when known. */
export function logDecision(fields: { orderId: string; reason: string } & Record<string, unknown>): void {
  logger?.info(fields, `dispatch: ${fields.reason}`);
}

/** Something failed (Redis or Postgres); dispatch carries on and the reconciler catches up. */
export function logProblem(fields: Record<string, unknown>, message: string): void {
  if (logger) logger.warn(fields, message);
  else console.warn(message, fields);
}
