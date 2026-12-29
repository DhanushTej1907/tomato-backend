// The parts of AI support that need neither a database nor an AI: sentences, template,
// guard and redaction.
import { describe, expect, it } from 'vitest';
import { buildSentences, fillBlanks, guardProblem, templateAnswer } from '../src/modules/support/answer.js';
import { quotaDay } from '../src/modules/support/daily-limit.js';
import type { OrderFacts } from '../src/modules/support/facts.js';
import { redact } from '../src/modules/support/redact.js';

const pickedUp: OrderFacts = {
  orderId: 'o',
  restaurantId: 'r',
  status: 'PICKED_UP',
  rider: { id: 'x', locationStatus: 'LIVE', kmToNextStop: 1.234 },
  eta: { minutes: 12, stale: false },
  delayReason: 'NOT_LATE',
  waitingMin: 3,
};

describe('sentences and template', () => {
  it('words the facts', () => {
    expect(buildSentences(pickedUp, [{ status: 'PLACED', minutesAgo: 20 }, { status: 'PICKED_UP', minutesAgo: 0 }])).toEqual({
      get_order: 'The order is picked up and on its way.',
      get_order_timeline: 'So far: placed 20 minutes ago, picked up just now.',
      get_rider_location: 'The rider is 1.2 km from the delivery address.',
      get_eta: 'It should arrive in about 12 minutes.',
      classify_delay: 'It is not running late.',
    });
  });

  it('adds the delay when the order is late or the question asks about it', () => {
    const ask = (question: string, facts: OrderFacts) => templateAnswer(question, facts, buildSentences(facts, []));
    expect(ask('where is it?', pickedUp)).toBe('The order is picked up and on its way. It should arrive in about 12 minutes.');
    expect(ask('why so late?', pickedUp)).toContain('It is not running late.');
    expect(ask('where is it?', { ...pickedUp, delayReason: 'RIDER_STALLED' })).toContain('longer than expected');
  });

  it('never gives an arrival time for a finished order', () => {
    const done: OrderFacts = { ...pickedUp, status: 'DELIVERED', rider: null, eta: null, delayReason: null };
    expect(templateAnswer('where is it?', done, buildSentences(done, []))).toBe('The order is delivered.');
  });
});

describe('the guard', () => {
  it.each([
    '{{STATUS}}',
    'Sorry about the wait! {{STATUS}} {{DELAY}} {{ETA}} Thank you for your patience.',
    'Thanks for asking. {{STATUS}}\n\n{{RIDER}} {{HISTORY}} Is there anything else I can help you with?',
    'I can only help with this order. {{STATUS}}',
  ])('allows: %s', (text) => expect(guardProblem(text)).toBeNull());

  it.each([
    // An invented status
    'Your order is DELIVERED. {{STATUS}}',
    'Good news, it has arrived! {{STATUS}}',
    '{{STATUS}} It is on\nthe way.',
    'It was cancelled. {{STATUS}}',
    // An invented arrival time
    '{{STATUS}} It comes in 15 minutes.',
    '{{STATUS}} It comes in fifteen minutes.',
    '{{STATUS}} You will have it soon.',
    '{{STATUS}} Expect it at 7:45.',
    '{{STATUS}} Any moment now!',
    // An invented reason
    '{{STATUS}} There is heavy traffic.',
    '{{STATUS}} The rain is bad.',
    '{{STATUS}} Your rider had an accident.',
    '{{STATUS}} The kitchen is busy.',
    // Ways around the lists
    '{{STATUS}} It was deli**vered**.',
    '{{STATUS}} आपका ऑर्डर पहुँच गया है।',
    '{{STATUS}} See https://example.test',
    '{{STATUS}} {{REFUND}}',
    // No status, or nothing usable
    'Hello! {{ETA}}',
    '',
    `{{STATUS}} ${'very '.repeat(200)}`,
  ])('refuses: %s', (text) => expect(guardProblem(text)).not.toBeNull());

  it('fills every blank, also twice', () => {
    const sentences = buildSentences(pickedUp, []);
    expect(fillBlanks('Hi! {{STATUS}} {{ETA}} {{ETA}}', sentences)).toBe(
      'Hi! The order is picked up and on its way. It should arrive in about 12 minutes. It should arrive in about 12 minutes.',
    );
  });
});

describe('redact', () => {
  it.each([
    ['mail me at asha.k+1@example.test please', 'mail me at [removed] please'],
    ['call +91 98765 43210 now', 'call [removed] now'],
    ['call (080) 2345-6789', 'call ([removed]'],
    ['order 5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f?', 'order [removed]?'],
    ['my token eyJhbGciOi.eyJzdWIiOi.c2ln', 'my token [removed]'],
    ['key abcdefghijklmnop_qrstuvwx123', 'key [removed]'],
    ['I waited 45 minutes for 2 dosas', 'I waited 45 minutes for 2 dosas'],
  ])('%s', (text, expected) => expect(redact(text)).toBe(expected));
});

it('the quota day changes at midnight Pacific time', () => {
  expect(quotaDay(new Date('2026-12-29T07:59:00Z'))).toBe('2026-12-28');
  expect(quotaDay(new Date('2026-12-29T08:00:00Z'))).toBe('2026-12-29');
});
