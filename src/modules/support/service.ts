// POST /api/support/ask: load the facts, let the AI word an answer around them, and use the
// template whenever there is no AI or its text breaks a rule.
import { desc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../../db/client.js';
import { orders, supportQueries } from '../../db/schema.js';
import { AppError } from '../../lib/errors.js';
import type { AuthUser } from '../auth/tokens.js';
import { assertCanViewOrder, getOrder, type OrderRow } from '../orders/service.js';
import { buildSentences, fillBlanks, guardProblem, templateAnswer, TOOL_BLANKS, type Sentences, type ToolName } from './answer.js';
import { takeAiRequest } from './daily-limit.js';
import { loadFacts, loadTimeline } from './facts.js';
import { AiRequestError, type StartChat, type ToolCall, type ToolResult } from './llm.js';
import { redact } from './redact.js';
import type { AskResponse, TemplateReason } from './schemas.js';

export const MAX_TOOL_CALLS = 4;

export interface SupportSettings {
  /** null: no API key, so every answer is the template. */
  startChat: StartChat | null;
  model: string;
  maxRequestsPerDay: number;
  /** The part of maxRequestsPerDay that all website demos together may use. */
  maxDemoRequestsPerDay: number;
  /** For the whole conversation with the AI, not for each request. */
  timeoutMs: number;
}

export async function askSupport(
  settings: SupportSettings,
  user: AuthUser,
  body: { question: string; order_id?: string | undefined },
  log: FastifyBaseLogger,
): Promise<AskResponse> {
  const startedMs = Date.now();
  const order = body.order_id ? await getOrder(body.order_id) : await newestOrderOf(user);
  // Before anything else happens. The user comes from the verified token, never from the AI.
  assertCanViewOrder(user, order);

  const [[facts], timeline] = await Promise.all([loadFacts([order.id]), loadTimeline(order.id)]);
  if (!facts) throw new Error('Order disappeared'); // cannot happen: orders are never deleted
  const sentences = buildSentences(facts, timeline);
  const question = redact(body.question);

  const ai = await askAi(settings, user.demo === true, question, sentences, log);
  const answer = ai.text === null ? templateAnswer(question, facts, sentences) : fillBlanks(ai.text, sentences);
  const answeredBy = ai.text === null ? 'template' : 'ai';

  try {
    await db.insert(supportQueries).values({
      userId: user.userId,
      orderId: order.id,
      question,
      answer,
      toolsUsed: ai.toolsUsed,
      delayReason: facts.delayReason,
      model: answeredBy === 'ai' ? settings.model : null, // null: the template answered
      latencyMs: Date.now() - startedMs,
    });
  } catch (error) {
    // The record is for us. The customer still gets the answer. Only the error's name is
    // logged: a database error's message can contain the question.
    log.error({ reason: (error as Error).name }, 'support: question not saved');
  }

  return {
    answer,
    answered_by: answeredBy,
    template_reason: ai.templateReason,
    order_id: order.id,
    facts: {
      status: facts.status,
      eta: facts.eta,
      delay_reason: facts.delayReason,
      rider: facts.rider && {
        location_status: facts.rider.locationStatus,
        km_to_next_stop: facts.rider.kmToNextStop === null ? null : Number(facts.rider.kmToNextStop.toFixed(1)),
      },
    },
    tools_used: ai.toolsUsed,
  };
}

async function newestOrderOf(user: AuthUser): Promise<OrderRow> {
  if (user.role !== 'customer') {
    throw new AppError(400, 'ORDER_ID_REQUIRED', 'Send order_id: only a customer can leave it out');
  }
  const [order] = await db.select().from(orders).where(eq(orders.customerId, user.userId)).orderBy(desc(orders.createdAt)).limit(1);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'You have no orders yet');
  return order;
}

interface AiResult {
  /** The AI's text, checked but with its blanks still open; null: use the template. */
  text: string | null;
  templateReason: TemplateReason | null;
  toolsUsed: ToolName[];
}

/** Never throws: whatever goes wrong with the AI, the customer gets the template answer. */
async function askAi(settings: SupportSettings, isDemo: boolean, question: string, sentences: Sentences, log: FastifyBaseLogger): Promise<AiResult> {
  const toolsUsed: ToolName[] = [];
  const useTemplate = (templateReason: TemplateReason): AiResult => ({ text: null, templateReason, toolsUsed });
  if (!settings.startChat) return useTemplate('NO_API_KEY');

  try {
    const signal = AbortSignal.timeout(settings.timeoutMs);
    const chat = settings.startChat();
    let input: string | ToolResult[] = question;
    let callsLeft = MAX_TOOL_CALLS;

    for (;;) {
      // Counted before each request, because every request uses Google's quota.
      // A demo takes from the demos' share first. When that is empty it stops there, so refused
      // demos never touch what is left for everybody else.
      if (isDemo && !(await takeAiRequest(settings.maxDemoRequestsPerDay, 'demo'))) return useTemplate('DAILY_LIMIT');
      if (!(await takeAiRequest(settings.maxRequestsPerDay))) return useTemplate('DAILY_LIMIT');
      const mayCallTools = callsLeft > 0;
      const turn = await chat.send(input, { mayCallTools, signal });

      if (turn.toolCalls.length === 0) {
        const problem = guardProblem(turn.text);
        if (problem === null) return { text: turn.text, templateReason: null, toolsUsed };
        log.warn({ problem }, 'support: AI text refused by the guard');
        return useTemplate('GUARD_REJECTED');
      }
      if (!mayCallTools) throw new Error('The AI asked for a tool after its last call');
      // Every call needs a result, also the ones over the limit.
      input = turn.toolCalls.map((call) => (callsLeft-- > 0 ? runTool(call, sentences, toolsUsed) : { ...call, result: { error: 'No more tool calls. Reply now.' } }));
    }
  } catch (error) {
    // Never the error's message: it can hold parts of the request.
    const google = error instanceof AiRequestError ? { googleStatus: error.httpStatus, googleCode: error.code } : {};
    log.warn({ reason: (error as Error).name, ...google, model: settings.model }, 'support: AI failed, using the template');
    return useTemplate('AI_ERROR');
  }
}

function runTool(call: ToolCall, sentences: Sentences, toolsUsed: ToolName[]): ToolResult {
  if (!Object.hasOwn(TOOL_BLANKS, call.name)) return { ...call, result: { error: 'There is no such tool' } };
  const name = call.name as ToolName;
  if (!toolsUsed.includes(name)) toolsUsed.push(name);
  return { ...call, result: { sentence: sentences[name], blank: TOOL_BLANKS[name] } };
}
