// A stand-in for api.stripe.com, for the tests: the objects and lists in the shapes Stripe gives them (as of
// Stripe-Version 2026-03-25.dahlia: an invoice's payment is an invoice_payment, a subscription's period is on
// its items), lists newest first with has_more, errors as Stripe words them, a restricted key refused with a
// 403, idempotency keys honoured, and an event for every change, readable by id and by list.
//
// The tests drive the other side through `act`: a buyer finishing a payment page, someone refunding or
// editing a price in Stripe's dashboard, a card that wants 3-D Secure.
import http from 'node:http';

const now = () => Math.floor(Date.now() / 1000);

/** a[b][0][c]=v -> { a: { b: [ { c: 'v' } ] } } */
export function decodeForm(text) {
  const root = {};
  for (const [k, v] of new URLSearchParams(text)) {
    const parts = k.replace(/\]/g, '').split('[');
    let o = root;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) o[p] = v;
      else o = (o[p] ??= {});
    });
  }
  const arrays = (o) => {
    if (!o || typeof o !== 'object') return o;
    const keys = Object.keys(o);
    if (keys.length && keys.every((x) => /^\d+$/.test(x))) return keys.sort((a, b) => a - b).map((x) => arrays(o[x]));
    for (const x of keys) o[x] = arrays(o[x]);
    return o;
  };
  return arrays(root);
}

export async function stubStripe({ key = 'sk_test_stub', livemode = false, account = {} } = {}) {
  let seq = 0; let clock = 0;
  const id = (prefix) => `${prefix}_${String(++seq).padStart(6, '0')}stub`;
  // Events made in one second keep their order: Stripe's `created` is seconds, so ties are normal.
  const stamp = () => now() + Math.floor(clock++ / 1000);
  const store = {
    customers: new Map(), payment_methods: new Map(), checkout_sessions: new Map(), payment_intents: new Map(), setup_intents: new Map(),
    charges: new Map(), refunds: new Map(), events: new Map(), webhook_endpoints: new Map(), products: new Map(),
    prices: new Map(), subscriptions: new Map(), invoices: new Map(), invoice_payments: new Map(),
    billing_portal_configurations: new Map(), portal_sessions: new Map(), disputes: new Map(),
  };
  const state = {
    keys: new Set([key]),
    denied: new Set(), // "POST /v1/products" etc.: what a restricted key may not do
    account: { id: 'acct_stub', object: 'account', country: 'US', default_currency: 'usd', charges_enabled: true, details_submitted: true, payouts_enabled: true, email: 'owner@shop.test', settings: { dashboard: { display_name: 'Stub Shop' } }, ...account },
    tax: { object: 'tax.settings', status: 'pending', defaults: { tax_behavior: null, tax_code: 'txcd_10000000' }, head_office: null },
    taxRegistrations: [],
    pmConfigs: [{ id: 'pmc_stub', object: 'payment_method_configuration', active: true, is_default: true, name: 'Default', card: { available: true, display_preference: { value: 'on' } }, link: { available: true, display_preference: { value: 'on' } }, us_bank_account: { available: false, display_preference: { value: 'off' } } }],
    requests: [], idempotent: new Map(), failNext: [],
  };

  const event = (type, object, previous) => {
    const e = { id: id('evt'), object: 'event', api_version: '2026-03-25.dahlia', created: stamp(), livemode, type,
      data: { object: structuredClone(object), ...(previous ? { previous_attributes: previous } : {}) }, pending_webhooks: 0, request: { id: null } };
    store.events.set(e.id, e);
    return e;
  };

  const card = (last4 = '4242', brand = 'visa') => ({ brand, last4, exp_month: 12, exp_year: 2030, country: 'US', funding: 'credit' });
  const newPaymentMethod = (customer, c = card()) => {
    const pm = { id: id('pm'), object: 'payment_method', type: 'card', card: c, customer: customer || null, created: stamp() };
    store.payment_methods.set(pm.id, pm);
    return pm;
  };
  const charge = (intent) => {
    const ch = { id: id('ch'), object: 'charge', amount: intent.amount, amount_refunded: 0, currency: intent.currency, payment_intent: intent.id, paid: true, refunded: false, status: 'succeeded', receipt_url: `https://pay.stripe.com/receipts/stub/${intent.id}`, created: stamp() };
    store.charges.set(ch.id, ch);
    return ch;
  };
  const succeedIntent = (intent) => {
    intent.status = 'succeeded'; intent.amount_received = intent.amount;
    intent.latest_charge = charge(intent).id;
    event('payment_intent.succeeded', intent);
    event('charge.succeeded', store.charges.get(intent.latest_charge));
    return intent;
  };

  const price = (form) => {
    const p = {
      id: id('price'), object: 'price', active: form.active !== 'false', currency: String(form.currency || 'usd').toLowerCase(),
      unit_amount: Number(form.unit_amount), product: form.product, lookup_key: form.lookup_key || null, nickname: form.nickname || null,
      recurring: form.recurring ? { interval: form.recurring.interval, interval_count: Number(form.recurring.interval_count || 1), usage_type: 'licensed' } : null,
      type: form.recurring ? 'recurring' : 'one_time', metadata: form.metadata || {}, tax_behavior: form.tax_behavior || 'unspecified', created: stamp(), livemode,
    };
    if (p.lookup_key) {
      const holder = [...store.prices.values()].find((x) => x.lookup_key === p.lookup_key);
      if (holder && form.transfer_lookup_key !== 'true') return { error: [400, { type: 'invalid_request_error', message: `A price (\`${holder.id}\`) already uses that lookup key.`, param: 'lookup_key' }] };
      if (holder) { holder.lookup_key = null; event('price.updated', holder, { lookup_key: p.lookup_key }); }
    }
    store.prices.set(p.id, p);
    event('price.created', p);
    return p;
  };

  const subscriptionFor = (session) => {
    const pr = store.prices.get(session.line_items[0].price);
    const start = stamp();
    const sub = {
      id: id('sub'), object: 'subscription', customer: session.customer, status: 'active', cancel_at_period_end: false, canceled_at: null, ended_at: null,
      start_date: start, created: start, livemode, metadata: session.subscription_data?.metadata || {},
      items: { object: 'list', data: [{ id: id('si'), object: 'subscription_item', price: structuredClone(pr), quantity: Number(session.line_items[0].quantity || 1), current_period_start: start, current_period_end: start + 30 * 86400 }], has_more: false },
      latest_invoice: null,
    };
    store.subscriptions.set(sub.id, sub);
    return sub;
  };
  const invoiceFor = (sub, customer, amount, currency, reason) => {
    const intent = { id: id('pi'), object: 'payment_intent', amount, currency, customer, status: 'requires_payment_method', metadata: {}, created: stamp(), livemode };
    store.payment_intents.set(intent.id, intent);
    succeedIntent(intent);
    const inv = { id: id('in'), object: 'invoice', customer, subscription: sub?.id || null, parent: sub ? { type: 'subscription_details', subscription_details: { subscription: sub.id, metadata: sub.metadata } } : null,
      status: 'paid', amount_paid: amount, amount_due: amount, currency, billing_reason: reason, number: `STUB-${seq}`, hosted_invoice_url: `https://invoice.stripe.com/i/stub/${seq}`, invoice_pdf: `https://pay.stripe.com/invoice/stub/${seq}/pdf`,
      lines: { object: 'list', data: sub ? [{ pricing: { price_details: { price: sub.items.data[0].price.id } }, quantity: sub.items.data[0].quantity }] : [], has_more: false },
      metadata: {}, created: stamp(), livemode };
    store.invoices.set(inv.id, inv);
    const ip = { id: id('inpay'), object: 'invoice_payment', invoice: inv.id, is_default: true, status: 'paid', amount_paid: amount, currency, payment: { type: 'payment_intent', payment_intent: intent.id }, created: stamp() };
    store.invoice_payments.set(ip.id, ip);
    if (sub) sub.latest_invoice = inv.id;
    event('invoice.paid', inv);
    return inv;
  };

  // ---------------------------------------------------------------------- the routes
  const list = (items, q, filter = () => true) => {
    let all = [...items].filter(filter).sort((a, b) => (b.created - a.created) || (b.id < a.id ? -1 : 1));
    if (q.starting_after) { const i = all.findIndex((x) => x.id === q.starting_after); all = all.slice(i + 1); }
    const limit = Math.min(Number(q.limit || 10), 100);
    return { object: 'list', data: all.slice(0, limit), has_more: all.length > limit, url: '' };
  };
  const expandPath = (obj, path) => {
    const [head, ...rest] = path.split('.');
    if (!obj) return;
    if (head === 'data' && Array.isArray(obj.data)) { for (const x of obj.data) expandPath(x, rest.join('.')); return; }
    const v = obj[head];
    if (typeof v === 'string') {
      const found = [...Object.values(store)].map((m) => m.get?.(v)).find(Boolean);
      if (found) obj[head] = structuredClone(found);
    }
    if (rest.length) expandPath(obj[head], rest.join('.'));
  };
  const expand = (obj, q) => { const o = structuredClone(obj); for (const p of [].concat(q.expand || [])) expandPath(o, p); return o; };

  const routes = [
    ['GET', /^\/v1\/account$/, () => state.account],
    ['GET', /^\/v1\/tax\/settings$/, () => state.tax],
    ['GET', /^\/v1\/tax\/registrations$/, (q) => list(state.taxRegistrations, q)],
    ['GET', /^\/v1\/payment_method_configurations$/, (q) => list(state.pmConfigs, q)],
    ['GET', /^\/v1\/billing_portal\/configurations$/, (q) => list(store.billing_portal_configurations.values(), q)],
    ['POST', /^\/v1\/billing_portal\/configurations$/, (q, f) => {
      const c = { id: id('bpc'), object: 'billing_portal.configuration', active: true, is_default: !store.billing_portal_configurations.size, features: f.features || {}, business_profile: f.business_profile || {}, metadata: f.metadata || {}, created: stamp() };
      store.billing_portal_configurations.set(c.id, c); return c;
    }],
    ['POST', /^\/v1\/billing_portal\/sessions$/, (q, f) => {
      if (!store.customers.has(f.customer)) return missing('customer', f.customer);
      const s = { id: id('bps'), object: 'billing_portal.session', customer: f.customer, configuration: f.configuration || null, return_url: f.return_url, url: `https://billing.stripe.com/p/session/stub_${seq}` };
      store.portal_sessions.set(s.id, s); return s;
    }],

    ['GET', /^\/v1\/customers$/, (q) => list(store.customers.values(), q)],
    ['GET', /^\/v1\/checkout\/sessions$/, (q) => list(store.checkout_sessions.values(), q)],
    ['GET', /^\/v1\/payment_intents$/, (q) => list(store.payment_intents.values(), q)],
    ['GET', /^\/v1\/refunds$/, (q) => list(store.refunds.values(), q)],
    ['GET', /^\/v1\/subscriptions$/, (q) => list(store.subscriptions.values(), q)],
    ['GET', /^\/v1\/invoices$/, (q) => list(store.invoices.values(), q)],
    ['GET', /^\/v1\/disputes$/, (q) => list(store.disputes.values(), q, (d) => !q.payment_intent || d.payment_intent === q.payment_intent)],
    ['POST', /^\/v1\/customers$/, (q, f) => {
      const c = { id: id('cus'), object: 'customer', email: f.email || null, name: f.name || null, metadata: f.metadata || {}, created: stamp(), livemode, invoice_settings: { default_payment_method: null } };
      store.customers.set(c.id, c); event('customer.created', c); return c;
    }],
    ['GET', /^\/v1\/customers\/([^/]+)$/, (q, f, [cid]) => store.customers.get(cid) || missing('customer', cid)],
    ['GET', /^\/v1\/customers\/([^/]+)\/payment_methods$/, (q, f, [cid]) => (store.customers.has(cid) ? list(store.payment_methods.values(), q, (p) => p.customer === cid) : missing('customer', cid))],
    ['POST', /^\/v1\/payment_methods\/([^/]+)\/detach$/, (q, f, [pid]) => {
      const pm = store.payment_methods.get(pid); if (!pm) return missing('payment_method', pid);
      if (!pm.customer) return [400, { type: 'invalid_request_error', message: `The payment method you provided is not attached to a customer so detachment is impossible.` }];
      pm.customer = null; event('payment_method.detached', pm); return pm;
    }],

    ['POST', /^\/v1\/checkout\/sessions$/, (q, f) => {
      if (!f.mode) return [400, { type: 'invalid_request_error', message: 'Missing required param: mode.', param: 'mode' }];
      if (f.customer && !store.customers.has(f.customer)) return missing('customer', f.customer);
      const items = (f.line_items || []).map((li) => {
        if (li.price && !store.prices.has(li.price)) return { bad: li.price };
        return li;
      });
      const bad = items.find((x) => x.bad);
      if (bad) return missing('price', bad.bad);
      for (const li of items) if (li.price && !store.prices.get(li.price).active) return [400, { type: 'invalid_request_error', message: `The price specified is inactive. This field only accepts active prices.`, param: 'line_items[0][price]' }];
      const amount = items.reduce((s, li) => s + Number(li.price ? store.prices.get(li.price).unit_amount : li.price_data.unit_amount) * Number(li.quantity || 1), 0);
      const currency = items[0]?.price ? store.prices.get(items[0].price).currency : items[0]?.price_data?.currency;
      if (f.mode === 'setup' && !f.currency) return [400, { type: 'invalid_request_error', message: 'Missing required param: currency.', param: 'currency' }];
      if (f.mode === 'setup' && f.automatic_tax) return [400, { type: 'invalid_request_error', message: 'automatic_tax cannot be used in setup mode.', param: 'automatic_tax' }];
      if (f.mode === 'payment' && !currency) return [400, { type: 'invalid_request_error', message: 'Missing required param: line_items[0][price_data][currency].' }];
      const embedded = f.ui_mode === 'embedded_page';
      if (f.ui_mode && !['embedded_page', 'hosted_page'].includes(f.ui_mode)) return [400, { type: 'invalid_request_error', message: `Invalid ui_mode: must be one of elements, embedded_page, form, or hosted_page`, param: 'ui_mode' }];
      if (!embedded && !f.success_url) return [400, { type: 'invalid_request_error', message: 'Missing required param: success_url.', param: 'success_url' }];
      const s = {
        id: id('cs_test'), object: 'checkout.session', mode: f.mode, status: 'open', payment_status: 'unpaid', customer: f.customer || null,
        customer_email: f.customer_email || null, customer_details: null, amount_total: amount, currency, metadata: f.metadata || {}, line_items: items,
        payment_intent: null, subscription: null, invoice: null, ui_mode: embedded ? 'embedded_page' : 'hosted_page',
        url: embedded ? null : `https://checkout.stripe.com/c/pay/stub_${seq}`, client_secret: embedded ? `cs_secret_${seq}` : null,
        success_url: f.success_url || null, cancel_url: f.cancel_url || null, automatic_tax: { enabled: f.automatic_tax?.enabled === 'true' },
        invoice_creation: f.invoice_creation ? { enabled: f.invoice_creation.enabled === 'true' } : null,
        saved_payment_method_options: f.saved_payment_method_options || null, payment_intent_data: f.payment_intent_data || null,
        subscription_data: f.subscription_data || null, branding_settings: f.branding_settings || null, created: stamp(), livemode,
      };
      store.checkout_sessions.set(s.id, s); return s;
    }],
    ['GET', /^\/v1\/checkout\/sessions\/([^/]+)$/, (q, f, [sid]) => (store.checkout_sessions.has(sid) ? expand(store.checkout_sessions.get(sid), q) : missing('checkout.session', sid))],

    ['POST', /^\/v1\/payment_intents$/, (q, f) => {
      if (!f.amount) return [400, { type: 'invalid_request_error', message: 'Missing required param: amount.', param: 'amount' }];
      const intent = { id: id('pi'), object: 'payment_intent', amount: Number(f.amount), currency: f.currency, customer: f.customer || null, payment_method: f.payment_method || null,
        description: f.description || null, metadata: f.metadata || {}, status: 'requires_confirmation', created: stamp(), livemode, latest_charge: null, amount_received: 0 };
      const pm = store.payment_methods.get(f.payment_method);
      if (f.confirm === 'true') {
        if (!pm || pm.customer !== f.customer) return [400, { type: 'invalid_request_error', message: 'The provided PaymentMethod was previously used with a PaymentIntent without Customer attachment.' }];
        if (pm.card.last4 === '3155') { intent.status = 'requires_action'; store.payment_intents.set(intent.id, intent); return [402, { type: 'card_error', code: 'authentication_required', message: 'This payment required an authentication action to complete, but `error_on_requires_action` was set.', payment_intent: intent }]; }
        if (pm.card.last4 === '0002') return [402, { type: 'card_error', code: 'card_declined', decline_code: 'generic_decline', message: 'Your card was declined.' }];
        store.payment_intents.set(intent.id, intent);
        succeedIntent(intent);
      } else store.payment_intents.set(intent.id, intent);
      return intent;
    }],
    ['GET', /^\/v1\/payment_intents\/([^/]+)$/, (q, f, [pid]) => (store.payment_intents.has(pid) ? expand(store.payment_intents.get(pid), q) : missing('payment_intent', pid))],

    ['POST', /^\/v1\/refunds$/, (q, f) => {
      const intent = store.payment_intents.get(f.payment_intent);
      if (!intent) return missing('payment_intent', f.payment_intent);
      const ch = store.charges.get(intent.latest_charge);
      const amount = f.amount ? Number(f.amount) : ch.amount - ch.amount_refunded;
      if (amount > ch.amount - ch.amount_refunded) return [400, { type: 'invalid_request_error', code: 'amount_too_large', message: `Refund amount ($${(amount / 100).toFixed(2)}) is greater than unrefunded amount on charge ($${((ch.amount - ch.amount_refunded) / 100).toFixed(2)})`, param: 'amount' }];
      return refund(intent, ch, amount, f.metadata || {}, f.reason || null);
    }],
    ['GET', /^\/v1\/refunds\/([^/]+)$/, (q, f, [rid]) => store.refunds.get(rid) || missing('refund', rid)],

    ['GET', /^\/v1\/events$/, (q) => {
      const types = [].concat(q.types || []);
      const gte = q.created?.gte ? Number(q.created.gte) : null;
      return list(store.events.values(), q, (e) => (!types.length || types.includes(e.type)) && (gte == null || e.created >= gte));
    }],
    ['GET', /^\/v1\/events\/([^/]+)$/, (q, f, [eid]) => store.events.get(eid) || missing('event', eid)],

    ['GET', /^\/v1\/webhook_endpoints$/, (q) => list(store.webhook_endpoints.values(), q)],
    ['POST', /^\/v1\/webhook_endpoints$/, (q, f) => {
      if (!f.url || !f.enabled_events) return [400, { type: 'invalid_request_error', message: 'Missing required param: url.' }];
      const w = { id: id('we'), object: 'webhook_endpoint', url: f.url, enabled_events: f.enabled_events, metadata: f.metadata || {}, description: f.description || null, api_version: f.api_version || null, status: 'enabled', secret: `whsec_stub${seq}`, created: stamp(), livemode };
      store.webhook_endpoints.set(w.id, w); return w;
    }],
    ['POST', /^\/v1\/webhook_endpoints\/([^/]+)$/, (q, f, [wid]) => {
      const w = store.webhook_endpoints.get(wid); if (!w) return missing('webhook_endpoint', wid);
      Object.assign(w, f.url ? { url: f.url } : {}, f.enabled_events ? { enabled_events: f.enabled_events } : {}, f.metadata ? { metadata: { ...w.metadata, ...f.metadata } } : {});
      const { secret, ...shown } = w; return shown;
    }],

    ['POST', /^\/v1\/products$/, (q, f) => {
      if (f.id && store.products.has(f.id)) return [400, { type: 'invalid_request_error', code: 'resource_already_exists', message: `Product already exists.`, param: 'id' }];
      const p = { id: f.id || id('prod'), object: 'product', name: f.name, description: f.description || null, active: f.active !== 'false', metadata: f.metadata || {}, tax_code: f.tax_code || null, default_price: null, created: stamp(), updated: stamp(), livemode };
      store.products.set(p.id, p); event('product.created', p); return p;
    }],
    ['GET', /^\/v1\/products$/, (q) => list(store.products.values(), q, (p) => q.active === undefined || String(p.active) === q.active)],
    ['GET', /^\/v1\/products\/([^/]+)$/, (q, f, [pid]) => store.products.get(pid) || missing('product', pid)],
    ['POST', /^\/v1\/products\/([^/]+)$/, (q, f, [pid]) => {
      const p = store.products.get(pid); if (!p) return missing('product', pid);
      const prev = {};
      for (const k of ['name', 'description']) if (k in f) { prev[k] = p[k]; p[k] = f[k] || null; }
      if ('active' in f) { prev.active = p.active; p.active = f.active === 'true'; }
      if (f.metadata) { prev.metadata = p.metadata; p.metadata = { ...p.metadata, ...f.metadata }; }
      p.updated = stamp(); event('product.updated', p, prev); return p;
    }],
    ['POST', /^\/v1\/prices$/, (q, f) => {
      if (!store.products.has(f.product)) return missing('product', f.product);
      const r = price(f); return r.error ? r.error : r;
    }],
    ['GET', /^\/v1\/prices$/, (q) => {
      const keys = [].concat(q.lookup_keys || []);
      if (keys.length > 10) return [400, { type: 'invalid_request_error', message: 'You may only specify up to 10 lookup_keys.' }];
      return list(store.prices.values(), q, (p) => (!keys.length || keys.includes(p.lookup_key)) && (q.active === undefined || String(p.active) === q.active) && (!q.product || p.product === q.product));
    }],
    ['GET', /^\/v1\/prices\/([^/]+)$/, (q, f, [pid]) => store.prices.get(pid) || missing('price', pid)],
    ['POST', /^\/v1\/prices\/([^/]+)$/, (q, f, [pid]) => {
      const p = store.prices.get(pid); if (!p) return missing('price', pid);
      for (const k of ['unit_amount', 'currency', 'recurring']) if (k in f) return [400, { type: 'invalid_request_error', message: `Received unknown parameter: ${k}`, param: k }];
      const prev = {};
      if ('active' in f) { prev.active = p.active; p.active = f.active === 'true'; }
      if ('nickname' in f) { prev.nickname = p.nickname; p.nickname = f.nickname || null; }
      if (f.metadata) { prev.metadata = p.metadata; p.metadata = { ...p.metadata, ...f.metadata }; }
      if ('lookup_key' in f) {
        const holder = [...store.prices.values()].find((x) => x.lookup_key === f.lookup_key && x.id !== p.id);
        if (holder && f.transfer_lookup_key !== 'true') return [400, { type: 'invalid_request_error', message: 'A price already uses that lookup key.' }];
        if (holder) holder.lookup_key = null;
        prev.lookup_key = p.lookup_key; p.lookup_key = f.lookup_key || null;
      }
      event('price.updated', p, prev); return p;
    }],

    ['GET', /^\/v1\/subscriptions\/([^/]+)$/, (q, f, [sid]) => store.subscriptions.get(sid) || missing('subscription', sid)],
    ['GET', /^\/v1\/invoices\/([^/]+)$/, (q, f, [iid]) => (store.invoices.has(iid) ? expand(store.invoices.get(iid), q) : missing('invoice', iid))],
    ['GET', /^\/v1\/invoice_payments$/, (q) => list(store.invoice_payments.values(), q, (p) => !q.invoice || p.invoice === q.invoice)],
  ];

  function missing(what, which) {
    return [404, { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${what}: '${which}'`, param: 'id' }];
  }

  function refund(intent, ch, amount, metadata, reason) {
    const r = { id: id('re'), object: 'refund', amount, currency: ch.currency, payment_intent: intent.id, charge: ch.id, status: 'succeeded', reason, metadata, created: stamp() };
    store.refunds.set(r.id, r);
    ch.amount_refunded += amount; ch.refunded = ch.amount_refunded >= ch.amount;
    event('refund.created', r);
    event('charge.refunded', ch);
    return r;
  }

  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const url = new URL(req.url, 'http://stub');
    const q = decodeForm(url.search.slice(1));
    const f = decodeForm(body);
    const out = (status, o) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
    state.requests.push({ method: req.method, path: url.pathname, query: q, form: f, version: req.headers['stripe-version'] || null, idempotencyKey: req.headers['idempotency-key'] || null });
    if (!state.keys.has(auth)) return out(401, { error: { type: 'invalid_request_error', message: `Invalid API Key provided: ${auth.slice(0, 8)}${'*'.repeat(8)}${auth.slice(-4)}` } });
    const routeKey = `${req.method} ${url.pathname.replace(/\/(cus|pi|price|prod|re|we|sub|in|cs_test|pm|evt|ch)_[A-Za-z0-9_]+/g, '/:id')}`;
    if (auth.startsWith('rk_') && [...state.denied].some((d) => routeKey.startsWith(d))) {
      return out(403, { error: { type: 'invalid_request_error', message: `The provided key '${auth.slice(0, 12)}***${auth.slice(-4)}' does not have the required permissions for this endpoint on account 'acct_stub'. Having the 'rak_${url.pathname.split('/')[2]}_${req.method === 'GET' ? 'read' : 'write'}' permission would allow this request to continue.` } });
    }
    const fail = state.failNext.findIndex((x) => routeKey.startsWith(x.route));
    if (fail >= 0) { const [x] = state.failNext.splice(fail, 1); return out(x.status || 500, { error: { type: 'api_error', message: x.message || 'An unknown error occurred' } }); }
    const idem = req.headers['idempotency-key'];
    if (req.method === 'POST' && idem && state.idempotent.has(idem)) return out(...state.idempotent.get(idem));
    for (const [m, re, fn] of routes) {
      const match = m === req.method && re.exec(url.pathname);
      if (!match) continue;
      const r = fn(q, f, match.slice(1).map(decodeURIComponent));
      const [status, o] = Array.isArray(r) ? [r[0], { error: r[1] }] : [200, r];
      if (req.method === 'POST' && idem) state.idempotent.set(idem, [status, o]);
      return out(status, o);
    }
    out(404, { error: { type: 'invalid_request_error', message: `Unrecognized request URL (${req.method}: ${url.pathname}).` } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;

  // ---------------------------------------------------------------------- the other side
  const act = {
    /** The buyer finishes Stripe's page: paid (subscription mode starts the subscription and pays its first invoice). */
    pay(sessionId, { save = false, last4 = '4242', email = 'buyer@test.test' } = {}) {
      const s = store.checkout_sessions.get(sessionId);
      if (!s.customer) {
        const c = { id: id('cus'), object: 'customer', email: s.customer_email || email, name: null, metadata: {}, created: stamp(), livemode, invoice_settings: {} };
        store.customers.set(c.id, c); s.customer = c.id;
      }
      s.customer_details = { email: s.customer_email || store.customers.get(s.customer).email || email, name: 'Test Buyer' };
      s.status = 'complete'; s.payment_status = 'paid';
      if (s.mode === 'subscription') {
        const pm = newPaymentMethod(s.customer, card(last4));
        const sub = subscriptionFor(s);
        const inv = invoiceFor(sub, s.customer, s.amount_total, s.currency, 'subscription_create');
        sub.default_payment_method = pm.id;
        s.subscription = sub.id; s.invoice = inv.id;
        event('customer.subscription.created', sub);
      } else {
        const intent = { id: id('pi'), object: 'payment_intent', amount: s.amount_total, currency: s.currency, customer: s.customer, payment_method: null, metadata: s.payment_intent_data?.metadata || {}, status: 'processing', created: stamp(), livemode };
        const pm = newPaymentMethod(save ? s.customer : null, card(last4));
        intent.payment_method = pm.id;
        store.payment_intents.set(intent.id, intent);
        succeedIntent(intent);
        s.payment_intent = intent.id;
        if (s.invoice_creation?.enabled) {
          const inv = { id: id('in'), object: 'invoice', customer: s.customer, status: 'paid', amount_paid: s.amount_total, currency: s.currency, number: `STUB-${seq}`, hosted_invoice_url: `https://invoice.stripe.com/i/stub/${seq}`, invoice_pdf: `https://pay.stripe.com/invoice/stub/${seq}/pdf`, metadata: {}, created: stamp(), livemode };
          store.invoices.set(inv.id, inv); s.invoice = inv.id;
        }
      }
      event('checkout.session.completed', s);
      return s;
    },
    /** The buyer saves a card on Stripe's page in setup mode: no payment, a setup intent with the card. */
    setup(sessionId, { last4 = '4242' } = {}) {
      const s = store.checkout_sessions.get(sessionId);
      const pm = newPaymentMethod(s.customer, card(last4));
      const si = { id: id('seti'), object: 'setup_intent', customer: s.customer, payment_method: pm.id, status: 'succeeded', metadata: {}, created: stamp(), livemode };
      store.setup_intents.set(si.id, si);
      s.setup_intent = si.id; s.status = 'complete'; s.payment_status = 'no_payment_required'; s.amount_total = 0;
      event('checkout.session.completed', s);
      return s;
    },
    /** A refund made in Stripe's dashboard. */
    refund(paymentIntentId, amount) {
      const intent = store.payment_intents.get(paymentIntentId);
      const ch = store.charges.get(intent.latest_charge);
      return refund(intent, ch, amount ?? ch.amount - ch.amount_refunded, {}, 'requested_by_customer');
    },
    /** Someone changes a product in Stripe's dashboard. */
    editProduct(pid, patch) { const p = store.products.get(pid); const prev = {}; for (const k of Object.keys(patch)) prev[k] = p[k]; Object.assign(p, patch); event('product.updated', p, prev); return p; },
    editPrice(pid, patch) { const p = store.prices.get(pid); Object.assign(p, patch); event('price.updated', p); return p; },
    /** The next period of a subscription is paid. */
    renew(subId) {
      const sub = store.subscriptions.get(subId); const it = sub.items.data[0];
      it.current_period_start = it.current_period_end; it.current_period_end += 30 * 86400;
      const inv = invoiceFor(sub, sub.customer, it.price.unit_amount * it.quantity, it.price.currency, 'subscription_cycle');
      event('customer.subscription.updated', sub, { items: {} });
      return inv;
    },
    cancel(subId, { atPeriodEnd = false } = {}) {
      const sub = store.subscriptions.get(subId);
      if (atPeriodEnd) { sub.cancel_at_period_end = true; event('customer.subscription.updated', sub, { cancel_at_period_end: false }); }
      else { sub.status = 'canceled'; sub.canceled_at = stamp(); sub.ended_at = stamp(); event('customer.subscription.deleted', sub); }
      return sub;
    },
    /** The buyer's bank disputes a payment. */
    dispute(paymentIntentId, { reason = 'fraudulent' } = {}) {
      const intent = store.payment_intents.get(paymentIntentId);
      const d = { id: id('dp'), object: 'dispute', amount: intent.amount, currency: intent.currency, charge: intent.latest_charge, payment_intent: intent.id, reason, status: 'needs_response', is_charge_refundable: false,
        evidence_details: { due_by: now() + 7 * 86400, has_evidence: false, past_due: false, submission_count: 0 }, metadata: {}, created: stamp(), livemode };
      store.disputes.set(d.id, d); event('charge.dispute.created', d); return d;
    },
    /** A card saved on a customer outside a checkout (for pay-saved tests). */
    savedCard(customerId, last4 = '4242') { return newPaymentMethod(customerId, card(last4)); },
    /** An event Stripe made for something else on the same account (another app, the dashboard). */
    foreignEvent(type = 'checkout.session.completed') {
      const s = { id: id('cs_test'), object: 'checkout.session', mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 999, currency: 'usd', metadata: { order: 'shopify-1' }, created: stamp() };
      store.checkout_sessions.set(s.id, s);
      return event(type, s);
    },
  };

  return {
    base, key, store, state, act,
    events: () => [...store.events.values()],
    requests: (filter = () => true) => state.requests.filter(filter),
    /** A restricted key with some calls refused: deny('POST /v1/products'). */
    restrictedKey(k = 'rk_test_restricted', denied = []) { state.keys.add(k); for (const d of denied) state.denied.add(d); return k; },
    failNext(route, status = 500, message) { state.failNext.push({ route, status, message }); },
    close: () => new Promise((r) => server.close(r)),
  };
}
