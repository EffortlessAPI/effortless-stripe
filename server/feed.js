// The pull feed: the server asks Stripe what happened instead of only waiting to be told. The doorbell is not
// always rung (no public address yet, the server was asleep, Stripe gave up), and Dev has no public address at
// all, so this alone is enough: on start, every few minutes while the server is up, and when a buyer lands back
// from Stripe's page.
//
// It reads Stripe's events (kept 30 days) from the newest one it has handled, oldest first, and hands each to
// handleEvent. The cursor is kept in the database (stripe.state 'cursor'), so a restart goes on where it was; a
// new or rebuilt payments table starts from 30 days back (stripe.begin), and what is already recorded stays one row.
// Asked with created >= cursor, so nothing made in the cursor's second is missed; those already handled are
// skipped by the ledger.
import { EVENT_TYPES, handleEvent } from './events.js';

const KEPT_S = 30 * 24 * 3600 - 3600; // Stripe keeps events 30 days; an hour less, so the first ask is always valid
const EVERY_MS = 5 * 60 * 1000;

export function stripeFeed(ctx, { every = EVERY_MS, now = () => Date.now() } = {}) {
  let running = null; let timer = null; let last = null;

  const once = async () => {
    if (!ctx.client) return { asked: false };
    const restarted = (await ctx.db.system('SELECT stripe.begin($1) AS r', [ctx.n.payments])).rows[0].r;
    if (restarted) ctx.log.log?.('stripe feed: the payments table is new, reading the last 30 days again');
    const cursor = (await ctx.db.system('SELECT stripe.get($1) AS v', ['cursor'])).rows[0].v;
    const from = Math.max(Number(cursor ?? 0), Math.floor(now() / 1000) - KEPT_S);
    const events = (await ctx.client.all('/events', { types: EVENT_TYPES, created: { gte: from } }))
      .sort((a, b) => (a.created - b.created) || (a.id < b.id ? -1 : 1));
    let failedAt = null; let handled = 0; let failed = 0;
    for (const event of events) {
      try {
        const r = await handleEvent(ctx, event);
        if (!r.skipped) handled += 1;
      } catch (e) {
        failed += 1;
        failedAt ??= event.created;
        ctx.log.error?.(`stripe feed: event ${event.id} (${event.type}) failed: ${e.message}`);
      }
    }
    // The cursor moves to the newest event's second; after a failure only to the failed one's, so it is asked again.
    const to = failedAt ?? (events.length ? events[events.length - 1].created : null);
    if (to != null && to > Number(cursor ?? 0)) await ctx.db.system('SELECT stripe.put($1, $2)', ['cursor', JSON.stringify(to)]);
    last = { at: new Date(now()).toISOString(), events: events.length, handled, failed };
    return { asked: true, ...last };
  };

  const run = () => once().catch((e) => { ctx.log.error?.(`stripe feed: ${e.message}`); last = { at: new Date(now()).toISOString(), error: e.message }; return { asked: true, error: e.message }; });
  let next = null;
  /**
   * Never two at once. A poll asked for while one runs is run once more right after it (all such callers share
   * that one): the running one may have listed Stripe's events before the payment the caller knows of existed.
   */
  const poll = () => {
    if (!running) {
      running = run().finally(() => { running = null; });
      return running;
    }
    next ??= running.then(() => { next = null; return poll(); });
    return next;
  };

  return {
    poll,
    last: () => last,
    start() {
      void poll();
      timer = setInterval(() => { void poll(); }, every);
      timer.unref?.();
      return this;
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
