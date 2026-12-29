// From facts to an answer, without any AI in this file.
//
// Each tool gives one ready-made sentence. The AI never writes such a sentence: it writes a
// blank, for example {{ETA}}, and fillBlanks() puts our sentence there. guardProblem() refuses
// a text in which the AI wrote a fact itself. So status, ETA and delay reason can only come
// from our own data (CLAUDE.md rule 10).
import type { DelayReason } from './delay.js';
import type { OrderFacts, TimelineEntry } from './facts.js';

/** Which blank each tool fills. */
export const TOOL_BLANKS = {
  get_order: '{{STATUS}}',
  get_order_timeline: '{{HISTORY}}',
  get_rider_location: '{{RIDER}}',
  get_eta: '{{ETA}}',
  classify_delay: '{{DELAY}}',
} as const;
export type ToolName = keyof typeof TOOL_BLANKS;
export const TOOL_NAMES = Object.keys(TOOL_BLANKS) as ToolName[];

/** The sentence each tool returns for one order. */
export type Sentences = Record<ToolName, string>;

const DELAY_SENTENCES: Record<DelayReason, string> = {
  PAYMENT_PENDING: 'It is held up because the payment has not arrived yet.',
  RESTAURANT_PREP_SLOW: 'It is late because the restaurant is taking longer than usual to prepare it.',
  NO_RIDER_AVAILABLE: 'It is late because no rider is available nearby yet.',
  OFFERS_TIMING_OUT: 'It is late because the riders we asked have not accepted it; we keep asking.',
  RIDER_FAR_AWAY: 'It is late because the rider is still far from the restaurant.',
  RIDER_STALLED: 'It is late because the rider is taking longer than expected or has stopped sending their position.',
  NOT_LATE: 'It is not running late.',
};

const minutes = (n: number) => (n === 1 ? '1 minute' : `${n} minutes`);

function statusSentence({ status, rider }: OrderFacts): string {
  switch (status) {
    case 'PLACED':
      return 'The order is placed and waiting for payment.';
    case 'ACCEPTED':
      return 'The order is accepted and the restaurant is preparing it.';
    case 'READY':
      return rider
        ? 'The order is ready and a rider is on the way to the restaurant.'
        : 'The order is ready at the restaurant and waiting for a rider.';
    case 'PICKED_UP':
      return 'The order is picked up and on its way.';
    case 'DELIVERED':
      return 'The order is delivered.';
    case 'CANCELLED':
      return 'The order is cancelled.';
  }
}

function riderSentence({ status, rider }: OrderFacts): string {
  if (!rider) return 'No rider is carrying the order at the moment.';
  if (rider.locationStatus === 'UNAVAILABLE') return "The rider's position cannot be read right now.";
  if (rider.kmToNextStop === null) return "The rider's position is not known.";
  const place = `${rider.kmToNextStop.toFixed(1)} km from ${status === 'PICKED_UP' ? 'the delivery address' : 'the restaurant'}`;
  return rider.locationStatus === 'STALE' ? `The rider was last seen ${place}.` : `The rider is ${place}.`;
}

function etaSentence({ status, eta }: OrderFacts): string {
  if (status === 'DELIVERED' || status === 'CANCELLED') return 'The order is finished, so there is no arrival time.';
  if (!eta) return 'There is no arrival estimate yet.';
  const base = `It should arrive in about ${minutes(eta.minutes)}`;
  return eta.stale ? `${base}, judging by the rider's last known position.` : `${base}.`;
}

function historySentence(timeline: TimelineEntry[]): string {
  if (timeline.length === 0) return 'There is no history for this order.';
  const steps = timeline.map(
    (step) => `${step.status.toLowerCase().replace('_', ' ')} ${step.minutesAgo === 0 ? 'just now' : `${minutes(step.minutesAgo)} ago`}`,
  );
  return `So far: ${steps.join(', ')}.`;
}

export function buildSentences(facts: OrderFacts, timeline: TimelineEntry[]): Sentences {
  return {
    get_order: statusSentence(facts),
    get_order_timeline: historySentence(timeline),
    get_rider_location: riderSentence(facts),
    get_eta: etaSentence(facts),
    classify_delay: facts.delayReason ? DELAY_SENTENCES[facts.delayReason] : 'The order is finished, so nothing is holding it up.',
  };
}

/** The answer without AI: the status, why it is late (if it is, or if asked), and the ETA if known. */
export function templateAnswer(question: string, facts: OrderFacts, sentences: Sentences): string {
  const late = facts.delayReason !== null && facts.delayReason !== 'NOT_LATE';
  const asksWhy = /\b(why|late|delay(ed)?|long|slow)\b/i.test(question);
  return [
    sentences.get_order,
    ...(late || asksWhy ? [sentences.classify_delay] : []),
    ...(facts.eta ? [sentences.get_eta] : []),
  ].join(' ');
}

export function fillBlanks(text: string, sentences: Sentences): string {
  let answer = text;
  for (const tool of TOOL_NAMES) answer = answer.replaceAll(TOOL_BLANKS[tool], sentences[tool]);
  return answer.trim();
}

export const MAX_AI_TEXT = 600;

// Words the AI must not write itself, because each one states a fact that belongs in a blank.
// The guard would rather refuse a harmless text than let a false one through: a refused text
// only means that the template answers.
const FORBIDDEN: { problem: string; words: RegExp }[] = [
  {
    problem: 'a status',
    words:
      /\b(placed|accepted|confirmed|ready|picked|collected|deliver(ed|ing)|cancell?ed|arriv(e|es|ed|ing)|reached|prepar(ed|ing)|cook(ed|ing)|completed?|dispatched|shipped|refund(s|ed)?|(on|en) (the|its|his|her|their|your) way|en route|out for delivery|at your (door|place|address))\b/i,
  },
  {
    problem: 'a time',
    words:
      /\b(min(ute)?s?|hours?|hrs?|sec(ond)?s?|half|quarter|soon|shortly|any (moment|time)|momentarily|today|tonight|tomorrow|almost|nearly|nearby|on time|on schedule|early)\b/i,
  },
  {
    problem: 'a reason or a person',
    words:
      /\b(because|due to|owing to|caused?|traffic|weather|rain(s|y|ing)?|storms?|flood(s|ing)?|accidents?|crash(ed)?|break ?down|broke|puncture|strike|busy|demand|rush|shortage|staff|kitchen|chef|restaurants?|riders?|drivers?|couriers?|payments?|paid|slow|stuck|lost|stalled|stopped|closed|holiday|festival|technical)\b/i,
  },
];

/** Why this AI text must not be used, or null if it is fine. `text` still has its blanks. */
export function guardProblem(text: string): string | null {
  if (text.trim() === '') return 'empty';
  if (text.length > MAX_AI_TEXT) return 'too long';
  // Every answer carries the real status, so even odd wording stands next to the truth.
  if (!text.includes(TOOL_BLANKS.get_order)) return 'no {{STATUS}}';

  let own = text; // what the AI wrote itself
  for (const blank of Object.values(TOOL_BLANKS)) own = own.replaceAll(blank, ' ');
  // Plain English letters and punctuation only. The word lists are English, so another script
  // could hide a claim. Symbols could make links, or split a word: "deli**vered".
  if (/[^A-Za-z\s.,!?;:'"()’‘“”–—-]/.test(own)) return 'a digit, symbol or non-English letter';
  if (/\b(https?|www)\b/i.test(own)) return 'a link';
  // Collapsed, so a line break inside "on the way" does not hide it.
  own = own.replace(/\s+/g, ' ');
  return FORBIDDEN.find(({ words }) => words.test(own))?.problem ?? null;
}
