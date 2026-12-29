// One error shape for every failure the API returns:
//   {"error": {"code", "message", "details", "request_id"}}
// Services throw AppError; errorHandler and notFoundHandler turn everything into that shape.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

/** An error we expect and want the client to see, e.g. new AppError(409, 'OFFER_EXPIRED', 'Offer has expired'). */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/** The error body, as a Zod schema, so routes can list it in their OpenAPI responses. */
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown(),
    request_id: z.string(),
  }),
});

/** The 429 answer, listed in /docs by every route that has a rate limit. */
export const rateLimitedResponseSchema = z
  .object({
    error: z.object({
      code: z.literal('RATE_LIMITED'),
      message: z.string(),
      details: z.object({ retry_after: z.number().int().meta({ description: 'Seconds to wait' }) }),
      request_id: z.string(),
    }),
  })
  .meta({
    description:
      'Too many requests in one minute. Wait `details.retry_after` seconds; the `Retry-After` header holds the same number.',
    examples: [
      {
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, try again in 12 s',
          details: { retry_after: 12 },
          request_id: '4f1c2a9e-6d0b-4c1e-9a57-0c8f5b3e7d21',
        },
      },
    ],
  });

function sendError(
  reply: FastifyReply,
  request: FastifyRequest,
  statusCode: number,
  code: string,
  message: string,
  details: unknown = null,
) {
  return reply.status(statusCode).send({
    error: { code, message, details, request_id: request.id },
  });
}

// Codes for the 4xx errors Fastify and its plugins raise themselves (bad JSON, body too large...).
const codeForStatus: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'RATE_LIMITED',
};

export function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if (error instanceof AppError) {
    return sendError(reply, request, error.statusCode, error.code, error.message, error.details);
  }

  // A request that failed a route's Zod schema. Turn each issue into {path, message},
  // with a readable path such as "body.items.0.qty".
  if (hasZodFastifySchemaValidationErrors(error)) {
    const where = error.validationContext ?? 'request';
    const details = error.validation.map((issue) => ({
      path: [where, ...issue.instancePath.split('/').filter(Boolean)].join('.'),
      message: issue.message,
    }));
    return sendError(reply, request, 400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }

  // Fastify's own client errors carry a 4xx statusCode and a message that is safe to show,
  // e.g. "Body is not valid JSON but content-type is set to 'application/json'".
  const status = error.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return sendError(reply, request, status, codeForStatus[status] ?? 'BAD_REQUEST', error.message);
  }

  // Anything else is a bug or an outage. The full error and stack go to the log, which the
  // request_id links to; the client gets a generic message so no internals leak.
  request.log.error({ err: error }, 'unexpected error');
  return sendError(reply, request, 500, 'INTERNAL_ERROR', 'Internal server error');
}

export function notFoundHandler(request: FastifyRequest, reply: FastifyReply) {
  // Path only: the query string could hold a token (?token= on the tracking route).
  const path = request.url.split('?')[0];
  return sendError(reply, request, 404, 'NOT_FOUND', `Route ${request.method} ${path} not found`);
}
