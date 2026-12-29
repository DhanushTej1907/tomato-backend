// Request and response shapes for POST /api/support/ask.
import { z } from 'zod';
import { orderStatus } from '../../db/schema.js';
import { etaSchema, LOCATION_STATUSES } from '../tracking/schemas.js';
import { TOOL_NAMES } from './answer.js';
import { DELAY_REASONS } from './delay.js';

export const MAX_QUESTION_LENGTH = 500;

export const askBodySchema = z
  .object({
    question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH),
    order_id: z.uuid().optional().meta({ description: "Left out: the customer's newest order. An admin must send it." }),
  })
  .meta({ examples: [{ question: 'Why is my order late?', order_id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f' }] });

export const delayReasonSchema = z.enum(DELAY_REASONS);

const templateReasonSchema = z.enum(['NO_API_KEY', 'DAILY_LIMIT', 'AI_ERROR', 'GUARD_REJECTED']);
export type TemplateReason = z.infer<typeof templateReasonSchema>;

export const askResponseSchema = z
  .object({
    answer: z.string(),
    answered_by: z.enum(['ai', 'template']),
    template_reason: templateReasonSchema.nullable().meta({
      description:
        'Why the template answered. NO_API_KEY; DAILY_LIMIT: today\'s AI requests are used up, or the part of them for demos; ' +
        'AI_ERROR: the AI failed or was too slow, or its use could not be counted; GUARD_REJECTED: the AI stated a fact itself.',
    }),
    order_id: z.uuid(),
    facts: z.object({
      status: z.enum(orderStatus.enumValues),
      eta: etaSchema.nullable(),
      delay_reason: delayReasonSchema.nullable().meta({ description: 'null for a delivered or cancelled order' }),
      rider: z
        .object({
          location_status: z.enum(LOCATION_STATUSES),
          km_to_next_stop: z.number().nullable().meta({ description: 'To the restaurant before pickup, then to the customer' }),
        })
        .nullable(),
    }),
    tools_used: z.array(z.enum(TOOL_NAMES)),
  })
  .meta({
    examples: [
      {
        answer: 'Sorry about the wait! The order is accepted and the restaurant is preparing it. It is late because the restaurant is taking longer than usual to prepare it.',
        answered_by: 'ai',
        template_reason: null,
        order_id: '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
        facts: { status: 'ACCEPTED', eta: null, delay_reason: 'RESTAURANT_PREP_SLOW', rider: null },
        tools_used: ['get_order', 'classify_delay'],
      },
    ],
  });
export type AskResponse = z.infer<typeof askResponseSchema>;
