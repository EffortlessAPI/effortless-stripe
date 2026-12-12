// One handler for Stripe's events, whichever way they arrive: the pull feed (feed.js) reads them from Stripe's
// list, the doorbell (POST /api/stripe/notify) reads the one it was told of back from Stripe by id. Never a body
// someone posted.
//
// An event's data is rendered in the API version that was current when it was made, not the seed's pinned one,
// so the handler reads the object itself again (with the pinned version) and works from that copy.
//
// Each event is handled once: the ledger (stripe.events) says which were, and is written after the work is done,
// so an event whose work failed is tried again. Two paths handling one event at the same moment write one row,
// because every row's id is Stripe's (payments.js). Anything not ours (another project, another stage, a payment
// this database never recorded) is acknowledged and left alone.
import { ours, recordRefund, settleSession, recordPayment } from './payments.js';

export const EVENT_TYPES = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'payment_intent.succeeded',
  'refund.created', 'refund.updated',
  'invoice.paid',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'product.updated', 'price.updated',
];

async function dispatch(ctx, event) {
  const o = event?.data?.object || {};
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      if (!ours(ctx, o.metadata)) return 'not ours';
      const done = await settleSession(ctx, String(o.id));
      return !done.paid ? 'not paid' : done.recorded ? 'recorded' : 'already recorded';
    }
    case 'payment_intent.succeeded': {
      // Only a saved-card charge: a Checkout payment is recorded from its session, which knows more.
      if (!ours(ctx, o.metadata) || o.metadata?.effortless_via !== 'saved') return 'not ours';
      const pi = await ctx.client.get(`/payment_intents/${encodeURIComponent(o.id)}`);
      if (pi.status !== 'succeeded') return 'not paid';
      const m = pi.metadata || {};
      const recorded = await recordPayment(ctx, { reference: pi.id, amount: pi.amount_received ?? pi.amount, currency: pi.currency, row: m.effortless_row, buyer: m.effortless_buyer,
        price: m.effortless_price, quantity: m.effortless_quantity, description: m.effortless_description, intent: pi.id, customer: pi.customer, created: pi.created });
      return recorded ? 'recorded' : 'already recorded';
    }
    case 'refund.created':
    case 'refund.updated': {
      const refund = await ctx.client.get(`/refunds/${encodeURIComponent(o.id)}`);
      const r = await recordRefund(ctx, refund);
      return !r.known ? 'not ours' : r.recorded ? 'recorded' : 'already recorded';
    }
    case 'invoice.paid':
      return ctx.subscriptions ? ctx.subscriptions.invoicePaid(ctx, String(o.id)) : 'not sold';
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      if (!ctx.subscriptions || !ours(ctx, o.metadata)) return 'not ours';
      return (await ctx.subscriptions.record(ctx, String(o.id))) ? 'recorded' : 'unchanged';
    case 'product.updated':
    case 'price.updated':
      // A change made in Stripe's dashboard to something the catalog owns: put back at once (the rulebook wins).
      if (!ctx.catalog || o.metadata?.managed_by !== 'effortless' || o.metadata?.effortless_project !== ctx.cfg.projectName) return 'not ours';
      return ctx.catalog.onChanged(ctx, event);
    default:
      return 'ignored';
  }
}

/** Handles one event (as read from Stripe). Returns { outcome, skipped }. Throws when the work failed: try again later. */
export async function handleEvent(ctx, event) {
  if (!event?.id) return { outcome: 'no event' };
  if ((await ctx.db.system('SELECT stripe.handled($1) AS h', [event.id])).rows[0].h) return { outcome: 'already handled', skipped: true };
  const outcome = await dispatch(ctx, event);
  await ctx.db.system('SELECT stripe.mark($1, $2, $3, $4)', [event.id, event.type, Number(event.created || 0), outcome]);
  return { outcome };
}
