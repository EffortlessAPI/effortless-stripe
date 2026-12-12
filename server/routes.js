// /api/stripe/*: the seed's routes. JSON unless said.
//
//   GET  /status                      what the app needs to show a pay button: configured, test or live, the
//                                     publishable key, the saved card, whether a guest may pay
//   GET  /row/:id                     what that row of payTable owes now, for its pay button
//   POST /checkout   { row | price, quantity, embedded, email }  -> { url, sessionId } | { clientSecret, sessionId, publishableKey }
//                                     row: pay what that row of payTable owes now (read here, never from the browser)
//                                     price: buy a catalog price by its id (catalog.js)
//   POST /confirm    { sessionId }    back from Stripe's page: { paid, row, amount, paymentId } (read from Stripe)
//   POST /pay-saved  { row }          charge the saved card, no page; 402 needs_checkout when the bank wants the buyer
//   POST /pay-saved  { price, quantity, attempt }   buy a one-time catalog price with the saved card, no page
//   POST /card       { embedded }     Stripe's form to save a card, charging nothing (<stripe-card>'s Change card)
//   POST /card-saved { sessionId }    keep the card that form saved on file
//   POST /remove-card                 forget the saved card (detached at Stripe too)
//   GET  /receipt/:paymentId[?session=cs_...]  -> 302 to Stripe's receipt or invoice
//   POST /refund     { paymentId, amount, attempt, reason }   the owner; the refund is its own row
//   POST /portal                      Stripe's customer portal for the signed-in buyer (subscriptions, cards, invoices)
//   POST /notify     { id }           Stripe's doorbell; GET /notify answers this stage's probe mark (endpoint.js)
//   GET  /owner, POST /sync           the owner page's data, and the catalog sync now (owner)
//   GET  /setup, GET /ui/<file>       the owner page, and the custom elements
import crypto from 'node:crypto';
import { handleEvent } from './events.js';
import { probeMark } from './endpoint.js';
import { cardLabel, customerOf, personOf, recordPayment, recordRefund, settleSession, stamp } from './payments.js';
import { toMinor, fromMinor } from './money.js';
import { singular } from './names.js';
import { accountCheck } from './account.js';
import { masked } from './keys.js';

export async function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (Buffer.isBuffer(req.body)) { try { return JSON.parse(req.body.toString('utf8') || '{}'); } catch { return {}; } }
  const chunks = []; let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > 64_000) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

const ID = /^[A-Za-z0-9_.:@-]{1,200}$/;
const fail = (status, error, message) => Object.assign(new Error(message || error), { status, code: error, words: message });

/** The app's own address for Stripe to send the buyer back to: PW_PUBLIC_URL, else this request's Host (never Origin). */
export function appAddress(ctx, req) {
  if (ctx.env.PW_PUBLIC_URL) return String(ctx.env.PW_PUBLIC_URL).replace(/\/+$/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) throw fail(400, 'bad_host', 'This request has no address to come back to.');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (/^(localhost|127\.|\[::1\])/.test(host) ? 'http' : 'https');
  return `${proto === 'http' ? 'http' : 'https'}://${host}`;
}

export function routes(ctx) {
  const { cfg, n } = ctx;
  let rings = 0; let window = 0;

  const needKeys = () => {
    if (!ctx.client) throw fail(503, 'not_configured', 'Card payments are not connected yet.');
  };
  const needOwner = (req) => {
    if (!req.stripe.owner) throw fail(req.stripe.who ? 403 : 401, req.stripe.who ? 'owner_only' : 'sign_in_required', 'Only the app\'s owner can do this.');
  };

  /** The row of payTable as the caller may see it (row-level security decides when signed in), with what it owes now. */
  const payRow = async (req, id) => {
    if (!n.payTable) throw fail(400, 'no_pay_table', 'This app does not take payments for rows.');
    if (!ID.test(id)) throw fail(404, 'not_found', `There is no such ${singular(cfg.payTable).toLowerCase()}.`);
    const sql = `SELECT "${ctx.payKey}"::text AS id, "${n.payAmount}" AS due, ${n.payDescription ? `"${n.payDescription}"::text` : 'NULL::text'} AS description
                   FROM public."${n.payView}" WHERE "${ctx.payKey}"::text = $1`;
    const w = req.stripe.who;
    const row = (await (w ? ctx.db.caller(w.token, sql, [id]) : ctx.db.system(sql, [id]))).rows[0];
    if (!row) throw fail(404, 'not_found', `There is no such ${singular(cfg.payTable).toLowerCase()}.`);
    return row;
  };

  const refused = (e) => {
    if (e.stripe?.type === 'card_error' || e.stripe?.code === 'authentication_required') {
      return fail(402, 'needs_checkout', e.stripe?.code === 'authentication_required' ? 'Your bank wants you to confirm this payment. Please pay on the card page this once.' : `The saved card was refused (${e.message}). Please pay on the card page.`);
    }
    return e;
  };

  /**
   * A catalog price bought with the saved card, no page (one-time prices: a subscription starts on Stripe's page).
   * Nothing is "due" to make a second click the same charge, so the button sends `attempt`, one id per purchase
   * it offers: a double click or a retry after a lost answer is the same charge; the next purchase has a new id.
   */
  const buySaved = async (req, body, w) => {
    if (!ctx.catalog) throw fail(400, 'no_catalog', 'This app does not sell from a catalog.');
    const attempt = String(body.attempt ?? '');
    if (!/^[A-Za-z0-9-]{8,64}$/.test(attempt)) throw fail(400, 'attempt_required', 'Please try again.');
    const { row, price, quantity, description, recurring } = await ctx.catalog.priceOf(ctx, body);
    if (recurring) throw fail(409, 'needs_checkout', 'A subscription starts on the card page.');
    const p = await personOf(ctx, w.claims.sub);
    if (!p?.stripe_customer_id || !p.stripe_payment_method_id) throw fail(409, 'needs_checkout', 'No card is saved.');
    const amount = Number(price.unit_amount) * quantity;
    let intent;
    try {
      intent = await ctx.client.post('/payment_intents', {
        amount, currency: price.currency, customer: p.stripe_customer_id, payment_method: p.stripe_payment_method_id, off_session: true, confirm: true, description,
        metadata: stamp(ctx, { effortless_price: row.id, effortless_quantity: String(quantity), effortless_buyer: p.key, effortless_via: 'saved', effortless_description: description }),
      }, `saved-${cfg.projectName}-${ctx.stage}-price-${row.id}-${quantity}-${p.key}-${attempt}`);
    } catch (e) { throw refused(e); }
    if (intent.status !== 'succeeded') throw fail(402, 'needs_checkout', 'The saved card could not be charged. Please pay on the card page.');
    await recordPayment(ctx, { reference: intent.id, amount: intent.amount_received ?? intent.amount, currency: intent.currency, buyer: p.key, price: row.id, quantity, description, intent: intent.id, customer: p.stripe_customer_id, created: intent.created });
    return { paid: true, price: row.id, amount: fromMinor(intent.amount_received ?? intent.amount, intent.currency), paymentId: `pay-${intent.id}` };
  };

  const buyer = async (req, email) => {
    const w = req.stripe.who;
    if (!w && !cfg.guestCheckout) throw fail(401, 'sign_in_required', 'Please sign in to pay.');
    const person = w ? await personOf(ctx, w.claims.sub) : null;
    return { signedIn: !!w, person, key: person?.key || null, email: person?.email || w?.claims?.email || (typeof email === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email.trim() : null) };
  };

  /** A Checkout Session: Stripe's page (hosted) or its form inside the app's page (embedded). */
  const session = async (req, form, { embedded }) => {
    const base = appAddress(ctx, req);
    const back = (p) => `${base}${p}${p.includes('?') ? '&' : '?'}stripe_session={CHECKOUT_SESSION_ID}`;
    const where = embedded
      ? { ui_mode: 'embedded_page', redirect_on_completion: 'never' }
      : { ui_mode: 'hosted_page', success_url: back(cfg.successPath), cancel_url: `${base}${cfg.cancelPath}` };
    const s = await ctx.client.post('/checkout/sessions', {
      ...form, ...where,
      ...(cfg.brandName ? { branding_settings: { display_name: cfg.brandName } } : {}),
      ...(cfg.collectTax && form.mode !== 'setup' ? { automatic_tax: { enabled: true }, ...(form.customer ? { customer_update: { address: 'auto', name: 'auto' } } : {}) } : {}),
    });
    return embedded ? { clientSecret: s.client_secret, sessionId: s.id, publishableKey: ctx.keys.publishable } : { url: s.url, sessionId: s.id };
  };

  const handlers = {
    'GET /status': async (req) => {
      const w = req.stripe.who;
      const person = w ? await personOf(ctx, w.claims.sub).catch(() => null) : null;
      return {
        configured: !!ctx.client && !ctx.problems.length, mode: ctx.keys.want, stage: ctx.stage, currency: ctx.currency || null,
        publishableKey: ctx.client ? ctx.keys.publishable : null,
        signedIn: !!w, guestCheckout: cfg.guestCheckout, savedCards: cfg.savedCards && !!n.people,
        card: person?.stripe_payment_method_id ? (person.payment_method_label || 'Saved card') : null,
        owner: req.stripe.owner, sells: { rows: cfg.payTable || null, catalog: !!n.prices, subscriptions: !!ctx.subscriptions },
        // Stripe.js of the pinned API version's release train (2026-03-25.dahlia: js.stripe.com/dahlia/stripe.js).
        stripeJs: `https://js.stripe.com/${(cfg.stripeVersion.split('.')[1] || 'v3')}/stripe.js`,
        ...(req.stripe.owner ? { problems: ctx.problems } : {}),
      };
    },

    // What a row owes now, for its pay button (row-level security decides whether the caller may see it).
    'GET /row': async (req, body, rest) => {
      if (!req.stripe.who && !cfg.guestCheckout) throw fail(401, 'sign_in_required', 'Please sign in to pay.');
      const row = await payRow(req, decodeURIComponent(rest));
      return { id: row.id, due: Math.max(0, Number(row.due ?? 0)), currency: ctx.currency || null, description: row.description || `${singular(cfg.payTable)} ${row.id}` };
    },

    'POST /checkout': async (req, body) => {
      needKeys();
      const b = await buyer(req, body.email);
      if (body.price != null) {
        if (!ctx.catalog) throw fail(400, 'no_catalog', 'This app does not sell from a catalog.');
        return session(req, await ctx.catalog.checkoutForm(ctx, req, b, body), { embedded: !!body.embedded && !!ctx.keys.publishable });
      }
      const row = await payRow(req, String(body.row ?? ''));
      const due = Number(row.due ?? 0);
      if (!(due > 0)) throw fail(400, 'nothing_due', 'Nothing is due.');
      const currency = ctx.currency;
      const description = (row.description || `${singular(cfg.payTable)} ${row.id}`).slice(0, 250);
      const save = cfg.savedCards && !!b.person;
      const meta = stamp(ctx, { effortless_table: cfg.payTable, effortless_row: row.id, effortless_buyer: b.key || '', effortless_save_card: save ? '1' : '0', effortless_description: description });
      const form = {
        mode: 'payment',
        line_items: [{ quantity: 1, price_data: { currency, unit_amount: toMinor(due, currency), product_data: { name: description } } }],
        metadata: meta,
        payment_intent_data: { metadata: meta, description },
        ...(b.person ? { customer: await customerOf(ctx, b.person) } : { customer_creation: 'always', ...(b.email ? { customer_email: b.email } : {}) }),
        ...(save ? { saved_payment_method_options: { payment_method_save: 'enabled' } } : {}),
        ...(cfg.documents === 'invoices' ? { invoice_creation: { enabled: true, invoice_data: { metadata: meta, description } } } : {}),
      };
      return session(req, form, { embedded: !!body.embedded && !!ctx.keys.publishable });
    },

    'POST /confirm': async (req, body) => {
      needKeys();
      const id = String(body.sessionId ?? '');
      if (!/^cs_[A-Za-z0-9_]{1,200}$/.test(id)) throw fail(400, 'session_required', 'No payment to confirm.');
      let done;
      try { done = await settleSession(ctx, id); } catch (e) {
        if (e.missing) throw fail(404, 'not_found', 'Stripe does not know this payment.');
        throw e;
      }
      void ctx.feed?.poll();
      if (!done.ours) throw fail(404, 'not_found', 'This payment is not this app\'s.');
      return { paid: done.paid, row: done.row, amount: done.amount, paymentId: done.paymentId || null, recorded: !!done.recorded };
    },

    'POST /pay-saved': async (req, body) => {
      needKeys();
      const w = req.stripe.who;
      if (!w) throw fail(401, 'sign_in_required', 'Please sign in to pay.');
      if (body.price != null) return buySaved(req, body, w);
      const row = await payRow(req, String(body.row ?? '')); // may the caller see it (row-level security)
      // What is due and the payments so far, from ONE snapshot: the key below is then the same for a second click
      // that comes before the first is recorded, and a click after it finds nothing due. (Read in two statements, a
      // second click could see the old amount and the new count: a second charge.)
      const now = (await ctx.db.system(
        `SELECT v."${n.payAmount}" AS due, (SELECT count(*)::int FROM public."${n.payments}" p WHERE p."${n.payLink}"::text = v."${ctx.payKey}"::text) AS before
           FROM public."${n.payView}" v WHERE v."${ctx.payKey}"::text = $1`, [row.id])).rows[0];
      const due = Number(now?.due ?? 0);
      if (!(due > 0)) throw fail(400, 'nothing_due', 'Nothing is due.');
      const p = await personOf(ctx, w.claims.sub);
      if (!p?.stripe_customer_id || !p.stripe_payment_method_id) throw fail(409, 'needs_checkout', 'No card is saved.');
      const currency = ctx.currency; const cents = toMinor(due, currency);
      const description = (row.description || `${singular(cfg.payTable)} ${row.id}`).slice(0, 250);
      // The same row, amount, payments so far and card: a second click or a retry after a lost answer is the same charge.
      const { before } = now;
      let intent;
      try {
        intent = await ctx.client.post('/payment_intents', {
          amount: cents, currency, customer: p.stripe_customer_id, payment_method: p.stripe_payment_method_id, off_session: true, confirm: true, description,
          metadata: stamp(ctx, { effortless_table: cfg.payTable, effortless_row: row.id, effortless_buyer: p.key, effortless_via: 'saved', effortless_description: description }),
        }, `saved-${cfg.projectName}-${ctx.stage}-${row.id}-${cents}-${before}-${p.stripe_payment_method_id}`);
      } catch (e) { throw refused(e); }
      if (intent.status !== 'succeeded') throw fail(402, 'needs_checkout', 'The saved card could not be charged. Please pay on the card page.');
      await recordPayment(ctx, { reference: intent.id, amount: intent.amount_received ?? intent.amount, currency: intent.currency, row: row.id, buyer: p.key, description, intent: intent.id, customer: p.stripe_customer_id, created: intent.created });
      return { paid: true, row: row.id, amount: fromMinor(intent.amount_received ?? intent.amount, intent.currency), paymentId: `pay-${intent.id}` };
    },

    // <stripe-card>'s Change card: Stripe's form saves a card and charges nothing; card-saved then keeps it on file.
    'POST /card': async (req, body) => {
      needKeys();
      const w = req.stripe.who;
      if (!w) throw fail(401, 'sign_in_required', 'Please sign in.');
      if (!(cfg.savedCards && n.people)) throw fail(400, 'no_saved_cards', 'This app does not keep cards.');
      const p = await personOf(ctx, w.claims.sub);
      if (!p) throw fail(404, 'not_found', 'There is no such person.');
      const form = { mode: 'setup', currency: ctx.currency, customer: await customerOf(ctx, p), metadata: stamp(ctx, { effortless_card_setup: '1', effortless_buyer: p.key }) };
      return session(req, form, { embedded: !!body.embedded && !!ctx.keys.publishable });
    },
    'POST /card-saved': async (req, body) => {
      needKeys();
      const w = req.stripe.who;
      if (!w) throw fail(401, 'sign_in_required', 'Please sign in.');
      const id = String(body.sessionId ?? '');
      if (!/^cs_[A-Za-z0-9_]{1,200}$/.test(id)) throw fail(400, 'session_required', 'No card to keep.');
      let done;
      try { done = await settleSession(ctx, id); } catch (e) { if (e.missing) throw fail(404, 'not_found', 'Stripe does not know this.'); throw e; }
      if (!done.ours) throw fail(404, 'not_found', 'This card is not this app\'s.');
      const now = await personOf(ctx, w.claims.sub);
      return { saved: !!done.cardSaved, card: now?.stripe_payment_method_id ? (now.payment_method_label || 'Saved card') : null };
    },

    'POST /remove-card': async (req) => {
      const w = req.stripe.who;
      if (!w) throw fail(401, 'sign_in_required', 'Please sign in.');
      const p = await personOf(ctx, w.claims.sub);
      if (!p) return { ok: true };
      // Every card Stripe keeps for this person, not only the one on file: Stripe's page offers saved cards too.
      if (ctx.client && p.stripe_customer_id) {
        try {
          for (const m of await ctx.client.all(`/customers/${encodeURIComponent(p.stripe_customer_id)}/payment_methods`, {}, 500)) {
            try { await ctx.client.post(`/payment_methods/${encodeURIComponent(m.id)}/detach`); } catch { /* already gone */ }
          }
        } catch (e) { if (!e.missing) throw e; }
      }
      await ctx.db.system(`UPDATE public."${n.people}" SET stripe_payment_method_id = NULL, payment_method_label = NULL WHERE "${n.personKey}"::text = $1`, [p.key]);
      return { ok: true };
    },

    'POST /refund': async (req, body) => {
      needKeys(); needOwner(req);
      const paymentId = String(body.paymentId ?? '');
      const attempt = String(body.attempt ?? '');
      if (!ID.test(paymentId) || !/^[A-Za-z0-9-]{8,64}$/.test(attempt)) throw fail(400, 'bad_request', 'Say which payment, how much, and send a new attempt id with each refund form.');
      const p = (await ctx.db.system(
        `SELECT p."${n.paymentKey}" AS id, p.amount, p.currency, p.stripe_payment_intent_id AS intent,
                coalesce((SELECT sum(r.amount) FROM public."${n.refunds}" r WHERE r."${n.paymentLink}" = p."${n.paymentKey}" AND coalesce(r.status, '') NOT IN ('failed', 'canceled')), 0) AS refunded
           FROM public."${n.payments}" p WHERE p."${n.paymentKey}" = $1`, [paymentId])).rows[0];
      if (!p) throw fail(404, 'not_found', 'There is no such payment.');
      if (!p.intent) throw fail(400, 'not_refundable', 'This payment was not taken by card here, so it cannot go back to one.');
      const left = toMinor(Number(p.amount) - Number(p.refunded), p.currency);
      const cents = body.amount == null || body.amount === '' ? left : toMinor(body.amount, p.currency);
      if (!Number.isFinite(cents) || cents <= 0) throw fail(400, 'bad_amount', 'Enter the amount to refund.');
      if (cents > left) throw fail(400, 'too_much', `At most ${fromMinor(left, p.currency)} ${p.currency.toUpperCase()} of this payment is left to refund.`);
      const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : '';
      let refund;
      try {
        refund = await ctx.client.post('/refunds', {
          payment_intent: p.intent, amount: cents,
          metadata: stamp(ctx, { effortless_payment: p.id, ...(reason ? { effortless_reason: reason } : {}) }),
        }, `refund-${cfg.projectName}-${ctx.stage}-${p.id}-${cents}-${attempt}`);
      } catch (e) {
        if (e.stripe?.type) throw fail(402, 'refund_refused', e.message);
        throw e;
      }
      if (refund.status === 'failed' || refund.status === 'canceled') throw fail(402, 'refund_refused', 'Stripe could not send this refund.');
      await recordRefund(ctx, refund);
      return { refunded: true, paymentId: p.id, refundId: refund.id, amount: fromMinor(refund.amount, refund.currency), status: refund.status };
    },

    'POST /notify': async (req, body) => {
      // The body says only which event to read; the event itself is read from Stripe with the secret key.
      if (!ctx.client) throw fail(404, 'not_found');
      const id = String(body?.id ?? '');
      if (!/^evt_[A-Za-z0-9_]{1,200}$/.test(id)) return { received: true };
      const minute = Math.floor(Date.now() / 60000);
      if (minute !== window) { window = minute; rings = 0; }
      // Every ring is a call to Stripe: past this many a minute, ring later (Stripe does; the feed finds it anyway).
      if (++rings > 120) throw fail(429, 'busy', 'Ring again later.');
      let event;
      try { event = await ctx.client.get(`/events/${encodeURIComponent(id)}`); } catch (e) {
        if (e.missing) return { received: true };
        throw fail(500, 'notify_failed', e.message);
      }
      try { await handleEvent(ctx, event); } catch (e) { throw fail(500, 'notify_failed', e.message); }
      return { received: true };
    },
    'GET /notify': async () => {
      const probe = probeMark(ctx);
      if (!probe) throw fail(404, 'not_found');
      return { probe };
    },

    'GET /catalog': async () => {
      // What is for sale, for the app's buy buttons: the rulebook's, never Stripe's.
      if (!ctx.catalog) return { products: [] };
      const { products, prices } = await (await import('./catalog.js')).readCatalog(ctx);
      return {
        products: products.filter((p) => p.is_active !== false).map((p) => ({
          id: p.id, title: p.title || p.id, description: p.description || '',
          prices: prices.filter((x) => x.product === p.id && x.is_active !== false).map((x) => ({ id: x.id, title: x.title || '', amount: Number(x.amount), currency: x.currency || ctx.currency, interval: x.interval || null, intervalCount: x.interval ? Number(x.interval_count || 1) : null })),
        })).filter((p) => p.prices.length),
      };
    },

    'POST /sync': async (req) => {
      needKeys(); needOwner(req);
      if (!ctx.catalog) throw fail(400, 'no_catalog', 'This app does not sell from a catalog.');
      try { return await ctx.catalog.sync(ctx); } catch (e) { if (e.report) return e.report; throw e; }
    },

    'POST /portal': async (req) => {
      needKeys();
      const w = req.stripe.who;
      if (!w) throw fail(401, 'sign_in_required', 'Please sign in.');
      const p = await personOf(ctx, w.claims.sub);
      if (!p?.stripe_customer_id) throw fail(409, 'no_customer', 'Nothing has been bought yet.');
      const sub = ctx.subscriptions || (await import('./subscriptions.js')).stripeSubscriptions();
      return { url: await sub.portalUrl(ctx, p.stripe_customer_id, `${appAddress(ctx, req)}${cfg.successPath}`) };
    },

    // The owner page's data: the account check, the keys (masked), the catalog's last sync, the doorbell and the feed,
    // and what Stripe reported (from the app's own tables, newest first).
    'GET /owner': async (req) => {
      // Disputes of this app's payments (the account may take payments for others too), each linked to Stripe,
      // where the evidence is answered. null: the key may not read disputes, or Stripe did not answer.
      const disputes = async () => {
        if (!ctx.client) return null;
        let list; try { list = await ctx.client.get('/disputes', { limit: 100 }); } catch { return null; }
        const intents = [...new Set((list.data || []).map((d) => (typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id)).filter(Boolean))];
        if (!intents.length) return [];
        const ours = new Map((await ctx.db.system(`SELECT stripe_payment_intent_id AS intent, "${n.paymentKey}" AS id FROM public."${n.payments}" WHERE stripe_payment_intent_id = ANY($1)`, [intents])).rows.map((r) => [r.intent, r.id]));
        const base = `https://dashboard.stripe.com/${ctx.live ? '' : 'test/'}`;
        return list.data.filter((d) => ours.has(typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent?.id)).map((d) => ({
          id: d.id, paymentId: ours.get(typeof d.payment_intent === 'string' ? d.payment_intent : d.payment_intent.id),
          amount: fromMinor(d.amount, d.currency), currency: d.currency, reason: d.reason, status: d.status,
          dueBy: d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000).toISOString() : null,
          created: new Date(d.created * 1000).toISOString(), link: `${base}disputes/${d.id}`,
        }));
      };
      needOwner(req);
      const now = Date.now();
      if (!ctx.checkCache || now - ctx.checkCache.at > 60000 || req.query.fresh) ctx.checkCache = { at: now, value: await accountCheck(ctx) };
      const q = async (sql, params) => { try { return (await ctx.db.system(sql, params)).rows; } catch { return null; } };
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
      const report = (await q('SELECT stripe.get($1) AS v', ['sync_report']))?.[0]?.v || null;
      return {
        stage: ctx.stage, mode: ctx.keys.want, problems: ctx.problems,
        keys: { secret: masked(ctx.keys.secret), publishable: ctx.keys.publishable, restricted: ctx.keys.restricted, present: ctx.keys.present },
        check: ctx.checkCache.value,
        settings: { guestCheckout: cfg.guestCheckout, collectTax: cfg.collectTax, documents: cfg.documents, currency: ctx.currency, savedCards: cfg.savedCards, liveStages: cfg.liveStages, payTable: cfg.payTable || null, catalog: !!ctx.catalog },
        sync: report, doorbell: ctx.endpoint.current(), feed: ctx.feed.last(),
        events: await q('SELECT * FROM stripe.recent(50)'),
        payments: await q(`SELECT * FROM public."${n.paymentsView}" ORDER BY paid_at DESC NULLS LAST LIMIT ${limit}`),
        refunds: await q(`SELECT * FROM public."${n.refundsView}" ORDER BY refunded_at DESC NULLS LAST LIMIT ${limit}`),
        subscriptions: ctx.subscriptions ? await q(`SELECT * FROM public."${n.subscriptionsView}" ORDER BY started_at DESC NULLS LAST LIMIT ${limit}`) : null,
        customers: await q(`SELECT stripe_customer_id AS customer, max(buyer_email) AS email, count(*)::int AS payments, sum(amount) AS paid, max(paid_at) AS last_paid
                              FROM public."${n.payments}" WHERE stripe_customer_id IS NOT NULL GROUP BY 1 ORDER BY max(paid_at) DESC LIMIT ${limit}`),
        disputes: await disputes(),
        // The column names of the rows above, which follow the project's table names.
        columns: { payment: n.paymentKey, refund: n.refundKey, subscription: n.subscriptionKey, row: n.payLink || null, buyer: n.buyerLink || null, price: n.priceLink || null, paymentLink: n.paymentLink, rowTable: cfg.payTable || null },
        dashboard: `https://dashboard.stripe.com/${ctx.live ? '' : 'test/'}`,
      };
    },

    'GET /receipt': async (req, body, rest) => {
      needKeys();
      const paymentId = decodeURIComponent(rest);
      if (!ID.test(paymentId)) throw fail(404, 'not_found', 'There is no such payment.');
      const sql = `SELECT "${n.paymentKey}" AS id, stripe_payment_intent_id AS intent, stripe_invoice_id AS invoice, stripe_checkout_session_id AS session FROM public."${n.paymentsView}" WHERE "${n.paymentKey}" = $1`;
      const w = req.stripe.who;
      let p = w ? (await ctx.db.caller(w.token, sql, [paymentId])).rows[0] : null;
      if (!p && (req.stripe.owner || req.query.session)) {
        const sys = (await ctx.db.system(sql, [paymentId])).rows[0];
        // A guest shows the payment page's id they came back with; the owner sees every receipt.
        if (sys && (req.stripe.owner || (sys.session && req.query.session === sys.session))) p = sys;
      }
      if (!p) throw fail(404, 'not_found', 'There is no such payment.');
      if (p.invoice) {
        const inv = await ctx.client.get(`/invoices/${encodeURIComponent(p.invoice)}`);
        if (inv.hosted_invoice_url) return { redirect: inv.hosted_invoice_url };
      }
      if (!p.intent) throw fail(404, 'no_receipt', 'Stripe has no receipt for this payment.');
      const intent = await ctx.client.get(`/payment_intents/${encodeURIComponent(p.intent)}`, { expand: ['latest_charge'] });
      const url = intent?.latest_charge?.receipt_url;
      if (!url) throw fail(404, 'no_receipt', 'Stripe has no receipt for this payment yet.');
      return { redirect: url };
    },
  };

  return { handlers, payRow, attemptId: () => crypto.randomUUID() };
}
