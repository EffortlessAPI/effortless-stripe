// Writing down what Stripe reported: payments, refunds, the buyer's saved card. Each row's id is made from Stripe's
// own id for it (pay-pi_..., re_...), so the database's key refuses a second row for the same payment even when
// the buyer's return, the doorbell and the pull feed all report it at the same moment.
//
// Every value written comes from an object read from Stripe with the secret key, never from a browser or a body.
import { fromMinor } from './money.js';

/** Is this Stripe object one this project and stage made? What the seed makes always says so in its metadata. */
export const ours = (ctx, metadata) => metadata?.effortless_project === ctx.cfg.projectName && String(metadata?.effortless_stage || '') === ctx.stage;

/** The metadata the seed writes on everything it makes at Stripe. */
export const stamp = (ctx, extra = {}) => ({ effortless_project: ctx.cfg.projectName, effortless_stage: ctx.stage, ...extra });

export const cardLabel = (pm) => {
  const c = pm?.card;
  if (!c) return 'Saved card';
  return `${String(c.brand || 'card').replace(/^./, (x) => x.toUpperCase())} ending ${c.last4}`;
};

const at = (seconds) => (seconds ? new Date(Number(seconds) * 1000).toISOString() : new Date().toISOString());

/** INSERT ... ON CONFLICT DO NOTHING on the seed's own table, with only the columns this project has. */
async function insertOnce(ctx, table, key, row) {
  const cols = Object.keys(row).filter((c) => c && row[c] !== undefined);
  const q = (c) => `"${c.replace(/"/g, '""')}"`;
  const r = await ctx.db.system(
    `INSERT INTO public.${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT (${q(key)}) DO NOTHING RETURNING ${q(key)}`, cols.map((c) => row[c]));
  return r.rowCount === 1;
}

/**
 * A payment, once. `p`: { reference (pi_... or in_...), amount (minor units), currency, row, buyer, price, quantity,
 * email, description, intent, session, invoice, customer, subscription, created }. Returns true when this call wrote it.
 */
export async function recordPayment(ctx, p) {
  const { n } = ctx;
  return insertOnce(ctx, n.payments, n.paymentKey, {
    [n.paymentKey]: `pay-${p.reference}`,
    ...(n.payLink ? { [n.payLink]: p.row || null } : {}),
    ...(n.buyerLink ? { [n.buyerLink]: p.buyer || null } : {}),
    ...(n.priceLink ? { [n.priceLink]: p.price || null } : {}),
    ...(p.subscription && ctx.hasSubscriptionLink ? { [n.subscriptionLink]: p.subscription } : {}),
    description: p.description || null,
    amount: fromMinor(p.amount, p.currency),
    currency: String(p.currency || '').toLowerCase(),
    quantity: p.quantity ? Number(p.quantity) : null,
    buyer_email: p.email || null,
    paid_at: at(p.created),
    stripe_payment_intent_id: p.intent || null,
    stripe_checkout_session_id: p.session || null,
    stripe_invoice_id: p.invoice || null,
    stripe_customer_id: p.customer || null,
    is_live: ctx.live,
    stage: ctx.stage,
  });
}

/**
 * A refund as Stripe gives it (made by the app or in Stripe's dashboard), on the payment it gives back. A refund
 * of a payment this database never recorded is not ours and is left alone. A refund's status can change later
 * (pending -> succeeded, or failed): the row follows it.
 */
export async function recordRefund(ctx, refund) {
  const { n } = ctx;
  if (!refund?.id || !refund.payment_intent) return { recorded: false, known: false };
  const pi = typeof refund.payment_intent === 'object' ? refund.payment_intent.id : String(refund.payment_intent);
  const paid = (await ctx.db.system(`SELECT "${n.paymentKey}" AS id FROM public."${n.payments}" WHERE stripe_payment_intent_id = $1 ORDER BY paid_at LIMIT 1`, [pi])).rows[0];
  if (!paid) return { recorded: false, known: false };
  const row = {
    [n.refundKey]: refund.id, [n.paymentLink]: paid.id, amount: fromMinor(refund.amount, refund.currency),
    currency: String(refund.currency || '').toLowerCase(), status: refund.status || null, reason: refund.reason || refund.metadata?.effortless_reason || null,
    refunded_at: at(refund.created), is_live: ctx.live, stage: ctx.stage,
  };
  const recorded = await insertOnce(ctx, n.refunds, n.refundKey, row);
  if (!recorded) {
    await ctx.db.system(`UPDATE public."${n.refunds}" SET status = $2 WHERE "${n.refundKey}" = $1 AND status IS DISTINCT FROM $2`, [refund.id, row.status]);
  }
  return { recorded, known: true, payment: paid.id };
}

/** The person as the payment code needs them, or null (no table of people, or not in it). */
export async function personOf(ctx, key) {
  const { n } = ctx;
  if (!n.people || !key) return null;
  return (await ctx.db.system(
    `SELECT "${n.personKey}"::text AS key, ${n.personEmail ? `"${n.personEmail}"::text` : 'NULL::text'} AS email,
            stripe_customer_id, stripe_payment_method_id, payment_method_label
       FROM public."${n.people}" WHERE "${n.personKey}"::text = $1`, [String(key)])).rows[0] || null;
}

/** The person at Stripe, made the first time they pay, and kept on their row. */
export async function customerOf(ctx, person) {
  if (person.stripe_customer_id) return person.stripe_customer_id;
  const c = await ctx.client.post('/customers', {
    email: person.email || undefined, metadata: stamp(ctx, { effortless_person: person.key }),
  }, `customer-${ctx.cfg.projectName}-${ctx.stage}-${person.key}`);
  await ctx.db.system(`UPDATE public."${ctx.n.people}" SET stripe_customer_id = $2 WHERE "${ctx.n.personKey}"::text = $1 AND stripe_customer_id IS NULL`, [person.key, c.id]);
  return (await personOf(ctx, person.key)).stripe_customer_id;
}

/**
 * A Checkout Session, read from Stripe: when it is ours and paid, the payment is recorded and, when the buyer
 * ticked Stripe's "save my card", the card kept on their row. Subscription sessions record the subscription; its
 * first payment is the invoice's (recordInvoice). Returns { ours, paid, recorded, row, amount, paymentId }.
 */
export async function settleSession(ctx, sessionId) {
  const s = await ctx.client.get(`/checkout/sessions/${encodeURIComponent(sessionId)}`, { expand: ['payment_intent.payment_method', 'setup_intent.payment_method'] });
  if (!ours(ctx, s.metadata)) return { ours: false, paid: false };
  const m = s.metadata;
  // A card saved with no payment (<stripe-card>'s Change card): nothing paid, the person's card on file changes.
  if (s.mode === 'setup') {
    const pm = s.setup_intent && typeof s.setup_intent === 'object' && typeof s.setup_intent.payment_method === 'object' ? s.setup_intent.payment_method : null;
    const customer = typeof s.customer === 'string' ? s.customer : s.customer?.id;
    if (s.status !== 'complete' || !pm?.id || !customer || String(pm.customer ?? '') !== String(customer) || !ctx.n.people) return { ours: true, paid: false, cardSaved: false };
    await ctx.db.system(`UPDATE public."${ctx.n.people}" SET stripe_payment_method_id = $2, payment_method_label = $3 WHERE stripe_customer_id = $1`, [customer, pm.id, cardLabel(pm)]);
    return { ours: true, paid: false, cardSaved: true, card: cardLabel(pm) };
  }
  const out = { ours: true, paid: s.payment_status === 'paid' || s.payment_status === 'no_payment_required', row: m.effortless_row || null, table: m.effortless_table || null, amount: fromMinor(s.amount_total || 0, s.currency) };
  if (!out.paid) return out;
  if (s.mode === 'subscription') {
    if (ctx.subscriptions && s.subscription) out.recorded = await ctx.subscriptions.record(ctx, String(s.subscription.id || s.subscription), m);
    return out;
  }
  const intent = s.payment_intent && typeof s.payment_intent === 'object' ? s.payment_intent : null;
  const reference = String(intent?.id ?? s.payment_intent ?? s.id);
  out.paymentId = `pay-${reference}`;
  out.recorded = await recordPayment(ctx, {
    reference, amount: s.amount_total, currency: s.currency, row: m.effortless_row, buyer: m.effortless_buyer, price: m.effortless_price,
    quantity: m.effortless_quantity, email: s.customer_details?.email || s.customer_email, description: m.effortless_description,
    intent: intent?.id ?? (typeof s.payment_intent === 'string' ? s.payment_intent : null), session: s.id,
    invoice: typeof s.invoice === 'string' ? s.invoice : s.invoice?.id, customer: typeof s.customer === 'string' ? s.customer : s.customer?.id,
    created: intent?.created || s.created,
  });
  const pm = intent?.payment_method && typeof intent.payment_method === 'object' ? intent.payment_method : null;
  // Kept only when the buyer ticked "save" on Stripe's page: the card is then attached to their Stripe customer.
  if (m.effortless_save_card === '1' && ctx.n.people && pm?.id && s.customer && String(pm.customer ?? '') === String(s.customer)) {
    await ctx.db.system(`UPDATE public."${ctx.n.people}" SET stripe_payment_method_id = $2, payment_method_label = $3 WHERE stripe_customer_id = $1`,
      [String(s.customer), pm.id, cardLabel(pm)]);
  }
  return out;
}
