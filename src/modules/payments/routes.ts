// POST /api/payments/webhook: the payment provider tells us a payment happened.
//
// No JWT: the provider proves who it is with an HMAC signature over the exact bytes it sent.
// It has no rate limit, so a provider's retry is never refused.
import type { FastifyInstance } from 'fastify';
import { errorResponseSchema, AppError } from '../../lib/errors.js';
import { config } from '../../config.js';
import { signatureHeadersSchema, webhookBodySchema, webhookResponseSchema } from './schemas.js';
import { handlePaymentEvent } from './service.js';
import { verifySignature } from './signature.js';

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  // Keep the raw bytes for this plugin only (CLAUDE.md rule 9). The signature covers the
  // exact bytes; JSON.parse then JSON.stringify could change spacing or key order and
  // break it. Fastify keeps content-type parsers per plugin, so every other route still
  // gets parsed JSON. '*' catches every content type, so request.body is always a Buffer.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_request, body, done) => {
    done(null, body);
  });

  app.post(
    '/webhook',
    {
      config: { rateLimit: 'none' },
      // The schemas below describe the route in /docs, but must not run before the
      // signature check (the body is still raw bytes here). This compiler accepts
      // everything; the handler verifies, then parses with webhookBodySchema itself.
      validatorCompiler: () => (data) => ({ value: data }),
      schema: {
        summary: 'Payment provider webhook (signed)',
        description:
          'Called by the payment provider, not by users. The X-Signature header must sign the exact body ' +
          'with the shared webhook secret, within 300 s of the server clock; otherwise 400 INVALID_SIGNATURE ' +
          '(details.reason: missing, malformed, timestamp_out_of_range or mismatch). Each event id is processed ' +
          'once: a repeat answers 200 with duplicate: true and changes nothing. A payment.succeeded event whose ' +
          'amount (rupees) equals the order total marks the order PAID and moves it PLACED -> ACCEPTED. Any other ' +
          'verified event is recorded and answered 200 with a `result` saying why nothing was accepted.',
        tags: ['payments'],
        headers: signatureHeadersSchema,
        body: webhookBodySchema,
        response: {
          200: webhookResponseSchema,
          400: errorResponseSchema,
          413: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const header = request.headers['x-signature'];

      // 1. Verify first. Nothing below runs on bytes we have not authenticated.
      verifySignature({
        header: typeof header === 'string' ? header : undefined,
        rawBody,
        secret: config.PAYMENT_WEBHOOK_SECRET,
        nowSeconds: Math.floor(Date.now() / 1000),
      });

      // 2. Only now parse.
      let json: unknown;
      try {
        json = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new AppError(400, 'BAD_REQUEST', 'Body is not valid JSON');
      }
      const parsed = webhookBodySchema.safeParse(json);
      if (!parsed.success) {
        // Same details shape as the global error handler's VALIDATION_ERROR.
        const details = parsed.error.issues.map((issue) => ({
          path: ['body', ...issue.path.map(String)].join('.'),
          message: issue.message,
        }));
        throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
      }

      // 3. Record and apply, once per event id.
      return handlePaymentEvent(parsed.data);
    },
  );
}
