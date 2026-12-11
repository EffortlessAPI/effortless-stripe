// Subscriptions (a recurring catalog price) and the invoices that pay them, as Stripe reports them.
//
// A subscription row follows Stripe's object (status, paid up to, cancelling at the period's end); each paid
// invoice is a payment row, made from the PaymentIntent that paid it, so a refund finds it the same way as any
// other payment. Shapes as of the pinned version (2026-03-25.dahlia): the period is on the subscription's item,
// and an invoice's payment is an invoice_payment (the invoice no longer names its PaymentIntent).
import { ours, recordPayment } from './payments.js';

const ts = (s) => (s ? new Date(Number(s) * 1000).toISOString() : null);

export function stripeSubscriptions() {
  const api = {
    /** The subscription as Stripe has it now, into its row (made or brought up to date). Returns true when ours. */
    async record(ctx, subId, sessionMeta = null) {
      const { n } = ctx;
      const sub = await ctx.client.get(`/subscriptions/${encodeURIComponent(subId)}`);
      const m = sub.metadata && sub.metadata.effortless_project ? sub.metadata : sessionMeta;
      if (!ours(ctx, m)) return false;
      const item = sub.items?.data?.[0] || {};
      let email = null;
      try { email = (await ctx.client.get(`/customers/${encodeURIComponent(sub.customer)}`)).email || null; } catch { /* not needed */ }
      const row = {
        [n.subscriptionKey]: sub.id,
        ...(n.buyerLink ? { [n.buyerLink]: m.effortless_buyer || null } : {}),
        ...(n.priceLink ? { [n.priceLink]: m.effortless_price || null } : {}),
        status: sub.status, quantity: Number(item.quantity || 1), buyer_email: email,
        current_period_end: ts(item.current_period_end ?? sub.current_period_end), cancel_at_period_end: !!sub.cancel_at_period_end,
        started_at: ts(sub.start_date || sub.created), ended_at: ts(sub.ended_at), stripe_customer_id: sub.customer, is_live: ctx.live, stage: ctx.stage,
      };
      const cols = Object.keys(row);
      const q = (c) => `"${c}"`;
      await ctx.db.system(
        `INSERT INTO public.${q(n.subscriptions)} (${cols.map(q).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
         ON CONFLICT (${q(n.subscriptionKey)}) DO UPDATE SET ${cols.filter((c) => c !== n.subscriptionKey && c !== n.buyerLink && c !== n.priceLink).map((c) => `${q(c)} = EXCLUDED.${q(c)}`).join(', ')}`,
        cols.map((c) => row[c]));
      return true;
    },

    /** A paid invoice: the period's payment, when it is a subscription of ours. */
    async invoicePaid(ctx, invoiceId) {
      const inv = await ctx.client.get(`/invoices/${encodeURIComponent(invoiceId)}`);
      const subId = inv.parent?.subscription_details?.subscription || (typeof inv.subscription === 'string' ? inv.subscription : inv.subscription?.id) || null;
      if (!subId) return 'not a subscription'; // a one-off invoice: its payment is recorded from its Checkout Session
      if (!(await api.record(ctx, subId))) return 'not ours';
      const sub = await ctx.client.get(`/subscriptions/${encodeURIComponent(subId)}`);
      const payments = await ctx.client.all('/invoice_payments', { invoice: inv.id }, 100);
      const paid = payments.find((p) => p.status === 'paid' && p.payment?.type === 'payment_intent');
      const pi = paid ? (typeof paid.payment.payment_intent === 'string' ? paid.payment.payment_intent : paid.payment.payment_intent?.id) : null;
      const m = sub.metadata || {};
      const recorded = await recordPayment(ctx, {
        reference: pi || inv.id, amount: inv.amount_paid, currency: inv.currency, buyer: m.effortless_buyer, price: m.effortless_price,
        quantity: sub.items?.data?.[0]?.quantity, email: inv.customer_email, description: m.effortless_description, intent: pi, invoice: inv.id,
        customer: inv.customer, subscription: subId, created: inv.status_transitions?.paid_at || inv.created,
      });
      return recorded ? 'recorded' : 'already recorded';
    },

    /** Stripe's customer portal for a buyer: their subscriptions, cards and invoices. The seed's own configuration. */
    async portalUrl(ctx, customer, returnUrl) {
      ctx.portalConfig ??= await (async () => {
        const mine = (await ctx.client.all('/billing_portal/configurations', {}, 200))
          .find((c) => c.active && c.metadata?.managed_by === 'effortless' && c.metadata?.effortless_project === ctx.cfg.projectName && c.metadata?.effortless_stage === ctx.stage);
        if (mine) return mine.id;
        const made = await ctx.client.post('/billing_portal/configurations', {
          features: {
            invoice_history: { enabled: true },
            payment_method_update: { enabled: true },
            subscription_cancel: { enabled: true, mode: 'at_period_end' },
            customer_update: { enabled: true, allowed_updates: ['email', 'address', 'tax_id'] },
          },
          metadata: { managed_by: 'effortless', effortless_project: ctx.cfg.projectName, effortless_stage: ctx.stage },
        }, `portal-config-${ctx.cfg.projectName}-${ctx.stage}`);
        return made.id;
      })();
      const s = await ctx.client.post('/billing_portal/sessions', { customer, configuration: ctx.portalConfig, return_url: returnUrl });
      return s.url;
    },
  };
  return api;
}
