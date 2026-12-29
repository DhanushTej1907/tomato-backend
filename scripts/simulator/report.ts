// Turns a result into text, and decides whether the run passed.
import { percentile } from './ledger.js';
import type { Reset } from './api.js';
import type { SimulationResult } from './run.js';

/** Every reason this run must not be called good. Empty means it passed. */
export function findFailures(result: SimulationResult): string[] {
  const { ledger, finalCheck } = result;
  const failures: string[] = [];
  for (const [reason, count] of result.stuck) failures.push(`${count} orders could not be delivered: ${reason}`);
  const add = (count: number, what: string) => {
    if (count > 0) failures.push(`${count} ${what}`);
  };
  add(ledger.doubleAssignments().length, 'double assignments');
  add(ledger.capacityBreaches.length, 'capacity breaches');
  add(ledger.lateAcceptsWon, 'accepts won after the offer had expired');
  if (finalCheck) {
    add(finalCheck.mismatches.length, 'orders whose final state does not match the replies');
    add(finalCheck.overloadedRiders.length, 'riders over capacity in the final read');
    add(finalCheck.notVerified.length, 'orders that could not be read back');
  } else {
    failures.push('the final check was skipped: NOT VERIFIED');
  }
  add(result.streams.filter((stream) => !stream.ok).length, 'live streams with a problem');
  add(sum(result.replies.filter((reply) => reply.kind === 'error').map((reply) => reply.count)), 'unexpected errors');
  // A run in which nothing happened proves nothing.
  if (![...ledger.orders.values()].some((order) => order.acceptedBy.length > 0)) failures.push('no order was ever accepted');
  return failures;
}

export function formatReport(result: SimulationResult): string[] {
  const { options, ledger, finalCheck, replies } = result;
  const lines: string[] = [];
  const title = (text: string) => lines.push('', text);
  const row = (label: string, value: string | number) => lines.push(`  ${label.padEnd(33)} ${value}`);
  const list = (items: string[]) => {
    for (const item of items.slice(0, 10)) lines.push(`      ${item}`);
    if (items.length > 10) lines.push(`      ... and ${items.length - 10} more`);
  };

  const orders = [...ledger.orders.values()];
  const windowEndMs = result.startMs + options.durationS * 1_000;
  const inWindow = orders.filter((order) => order.deliveredAtMs !== null && order.deliveredAtMs <= windowEndMs).length;
  const open = orders.filter((order) => order.deliveredAtMs === null);
  const waiting = open.filter((order) => order.readySentAtMs !== null && order.acceptedBy.length === 0).length;

  const partial = result.endedBecause === 'interrupted' ? '  *** PARTIAL: the run was interrupted ***' : '';
  lines.push('', `===== RiderFlow simulation report =====${partial}`);
  row('server', options.baseUrl);
  row('load', `${options.orders} orders over ${options.durationS} s, ${options.riders} riders, ${options.customers} customers`);
  row('rider speed', `${options.speed} x 20 km/h, ${Math.round(options.ignoreRate * 100)} % of offers ignored`);
  row('ended', `after ${result.elapsedS.toFixed(1)} s: ${result.endedBecause}`);

  title('Orders');
  row('placed', `${orders.length} of ${options.orders}`);
  row('delivered', `${orders.length - open.length} (${inWindow} of them within the ${options.durationS} s)`);
  row('never paid or never sent READY', open.filter((order) => order.readySentAtMs === null).length);
  row('assigned, not delivered yet', open.filter((order) => order.acceptedBy.length > 0).length);
  row('still waiting for a rider', waiting);
  if (result.stuck.size > 0) {
    title('Orders that could not be delivered, and the request that failed');
    for (const [reason, count] of result.stuck) row(reason, count);
    if ([...result.stuck.keys()].some((reason) => reason.includes('INVALID_SIGNATURE'))) {
      lines.push('  The server refused our payment signature. PAYMENT_WEBHOOK_SECRET here is probably not the');
      lines.push("  server's, or this PC's clock is more than 300 s wrong.");
    }
  }

  title(`Speed (from sending READY; includes the wait until a rider asks for offers: every ${options.pollEveryMs / 1_000} s)`);
  const times = (pick: (order: (typeof orders)[number]) => number | null) =>
    orders.flatMap((order) => {
      const atMs = pick(order);
      return atMs === null || order.readySentAtMs === null ? [] : [(atMs - order.readySentAtMs) / 1_000];
    });
  const timing = (label: string, values: number[]) => {
    const text = (percent: number) => `${percentile(values, percent)!.toFixed(1)} s`;
    row(label, values.length === 0 ? 'none' : `median ${text(50)}, p95 ${text(95)}, max ${text(100)}  (${values.length} orders)`);
  };
  timing('READY to first offer seen', times((order) => order.firstOfferSeenAtMs));
  timing('READY to assigned', times((order) => order.acceptedAtMs));
  timing('READY to delivered', times((order) => order.deliveredAtMs));

  title('Batching (straight-line km, the way to the restaurant included)');
  const batchIds = [...result.finalOrders.values()].flatMap((order) => (order?.batchId ? [order.batchId] : []));
  row('orders with a batch_id', `${batchIds.length} (${new Set(batchIds).size} batches, ${result.batchesDriven} collected on one trip)`);
  const deliveredCount = orders.length - open.length;
  row('km driven per delivered order', deliveredCount === 0 ? 'none' : (result.kmDriven / deliveredCount).toFixed(2));

  title('Safety');
  row('double assignments', ledger.doubleAssignments().length);
  list(ledger.doubleAssignments());
  row('capacity breaches', ledger.capacityBreaches.length);
  list(ledger.capacityBreaches);
  row('most orders one rider carried', ledger.highestLoad);
  row('late accepts', `${result.lateAcceptsRefused} refused, ${ledger.lateAcceptsWon} succeeded (must be 0)`);
  if (finalCheck) {
    row('orders read back at the end', `${orders.length - finalCheck.notVerified.length} of ${orders.length}`);
    row('rider or status mismatches', finalCheck.mismatches.length);
    list(finalCheck.mismatches);
    row('riders over capacity at the end', finalCheck.overloadedRiders.length);
    list(finalCheck.overloadedRiders);
  } else {
    row('final check', 'NOT VERIFIED (skipped)');
  }

  title('Expected refusals (409, part of normal work)');
  const show = (kind: 'expected' | 'error') => {
    const found = replies.filter((reply) => reply.kind === kind);
    if (found.length === 0) lines.push('  none');
    for (const reply of found) row(`${reply.endpoint}: ${reply.status || 'no reply'} ${reply.code ?? ''}`, reply.count);
  };
  show('expected');
  title('Real errors (5xx, network, any other 4xx)');
  show('error');

  title('Always shown, also when 0');
  row('429 rate limited', sum(replies.filter((reply) => reply.status === 429).map((reply) => reply.count)));
  lines.push(...formatResets(result));

  title('Live tracking streams');
  if (result.streams.length === 0) lines.push('  none checked');
  for (const stream of result.streams) lines.push(`  ${stream.ok ? 'OK  ' : 'FAIL'} ${stream.orderId.slice(0, 8)}  ${stream.detail}`);

  title('Other');
  row('requests sent', sum(replies.map((reply) => reply.count)));
  row('offers ignored on purpose', result.offersIgnored);
  row('offers from older runs (declined)', result.offersFromOlderRuns);
  row('leftover orders cancelled after', result.cancelledAfterwards);

  const failures = findFailures(result);
  // Failed runs already list resets under the errors and above; a good one must name them too.
  const resetNote = result.resets.length > 0 ? `, with ${result.resets.length} connection resets (each answered on one retry)` : '';
  lines.push('');
  if (failures.length > 0) {
    lines.push('RESULT: FAILED');
    for (const failure of failures) lines.push(`  - ${failure}`);
  } else if (result.endedBecause === 'interrupted') {
    lines.push(`RESULT: no problem found, but the run was interrupted, so this is only a PARTIAL result${resetNote}`);
  } else {
    const undelivered = options.orders - (orders.length - open.length);
    lines.push(`RESULT: PASSED${undelivered > 0 ? `, but ${undelivered} of ${options.orders} orders were not delivered in time` : ''}${resetNote}`);
  }
  return lines;
}

/** Every ECONNRESET of the run: how many, on which requests, and when. */
function formatResets({ resets, startMs }: SimulationResult): string[] {
  const lines = [`  ${'connection resets (ECONNRESET)'.padEnd(34)}${resets.length}`];
  if (resets.length === 0) return lines;
  for (const endpoint of new Set(resets.map((reset) => reset.endpoint))) {
    const own = resets.filter((reset) => reset.endpoint === endpoint);
    const count = (retry: Reset['retry']) => own.filter((reset) => reset.retry === retry).length;
    lines.push(`      ${endpoint}: ${own.length} (answered on the retry: ${count('answered')}, retry failed: ${count('failed')}, no retry allowed or left: ${count('none')})`);
  }
  // All at one moment points to a network drop; spread out points to reused connections.
  const seconds = resets.map((reset) => ((reset.atMs - startMs) / 1_000).toFixed(1));
  lines.push(`      at second: ${seconds.slice(0, 20).join(', ')}${seconds.length > 20 ? ', ...' : ''}`);
  return lines;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
