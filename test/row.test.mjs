// Step 2: paying for a row. Checkout, coming back, the doorbell, the pull feed, refunds, receipts, saved cards,
// and a payment recorded once whichever path reports it, even all three at the same moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { pgAvailable, freshDb } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { buildProject, projectDb, projectServer, rows, ROW_CONFIG } from './project.mjs';

const skip = !(await pgAvailable());
const T = (name, fn) => test(name, { skip: skip && 'no Postgres at STRIPE_TEST_PG' }, fn);

/** A fresh database, stand-in Stripe and project server per test. */
async function world(name, opts = {}) {
  const db = await projectDb(name, opts.config || ROW_CONFIG);
  const stripe = await stubStripe(opts.stub);
  const srv = await projectServer({ db, stripe, ...opts });
  return { db, stripe, srv, call: srv.call, async close() { await srv.close(); await stripe.close(); await db.drop(); } };
}
const session = (w, id) => w.stripe.store.checkout_sessions.get(id);

T('checkout: the amount is the row\'s, read on the server; the browser\'s is ignored; the buyer becomes a Stripe customer', async () => {
  const w = await world('checkout');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r3', amount: 1, unit_amount: 1 }, { as: 'p-bob', headers: { 'x-forwarded-host': 'shop.example.test', origin: 'https://evil.test' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = session(w, r.body.sessionId);
    assert.equal(s.amount_total, 10000, 'Cat\'s registration: 120 less 20 discount, as the database says');
    assert.equal(s.line_items[0].price_data.product_data.name, 'Cat at the retreat');
    assert.equal(s.metadata.effortless_project, 'shop');
    assert.equal(s.metadata.effortless_stage, 'dev');
    assert.equal(s.metadata.effortless_row, 'r3');
    assert.equal(s.metadata.effortless_buyer, 'p-bob', 'Bob may pay for Cat (row-level security decides who sees what)');
    assert.equal(s.saved_payment_method_options.payment_method_save, 'enabled');
    assert.match(s.success_url, /^https:\/\/shop\.example\.test\/\?stripe_session=\{CHECKOUT_SESSION_ID\}$/, 'back to the Host, never the Origin');
    assert.equal(r.body.url, s.url);
    const bob = (await rows(w.db, "SELECT stripe_customer_id FROM participants WHERE participant_id = 'p-bob'"))[0];
    assert.equal(s.customer, bob.stripe_customer_id);
    // A second checkout reuses the customer.
    await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    assert.equal(w.stripe.store.customers.size, 1);
    assert.ok(w.stripe.requests().every((q) => q.version === '2026-03-25.dahlia'));

    const emb = await w.call('POST', '/api/stripe/checkout', { row: 'r1', embedded: true }, { as: 'p-bob' });
    assert.equal(emb.body.publishableKey, 'pk_test_stub');
    assert.ok(emb.body.clientSecret);
    assert.equal(session(w, emb.body.sessionId).ui_mode, 'embedded_page');
  } finally { await w.close(); }
});

T('checkout: nothing due, no such row, not signed in, and guests when the owner allows them', async () => {
  const w = await world('refusals');
  try {
    assert.equal((await w.call('POST', '/api/stripe/checkout', { row: 'r2' }, { as: 'p-bob' })).body.error, 'nothing_due');
    assert.equal((await w.call('POST', '/api/stripe/checkout', { row: 'nope' }, { as: 'p-bob' })).status, 404);
    assert.equal((await w.call('POST', '/api/stripe/checkout', { row: "r1' OR 1=1 --" }, { as: 'p-bob' })).status, 404);
    const anon = await w.call('POST', '/api/stripe/checkout', { row: 'r1' });
    assert.equal(anon.status, 401);
    assert.equal(anon.body.error, 'sign_in_required');
  } finally { await w.close(); }
  const g = await world('guest', { config: { ...ROW_CONFIG, guestCheckout: 'true' } });
  try {
    const r = await g.call('POST', '/api/stripe/checkout', { row: 'r1', email: 'walk-in@example.test' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = session(g, r.body.sessionId);
    assert.equal(s.customer, null);
    assert.equal(s.customer_email, 'walk-in@example.test');
    assert.equal(s.metadata.effortless_buyer, '');
    assert.equal(s.saved_payment_method_options, null, 'a guest has nowhere to keep a card');
  } finally { await g.close(); }
});

T('confirm, doorbell and feed at the same moment: one payment row; the card kept; the amount due drops to 0', async () => {
  const w = await world('once');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    w.stripe.act.pay(r.body.sessionId, { save: true, last4: '1881' });
    const completed = w.stripe.events().find((e) => e.type === 'checkout.session.completed');
    const results = await Promise.all([
      w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId }),
      w.call('POST', '/api/stripe/notify', { id: completed.id }),
      w.srv.ctx.feed.poll(),
      w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId }),
    ]);
    assert.equal(results[0].body.paid, true);
    assert.equal(results[0].body.row, 'r1');
    assert.equal(results[0].body.amount, 120);
    const pays = await rows(w.db, 'SELECT * FROM payments');
    assert.equal(pays.length, 1, 'recorded once');
    assert.equal(pays[0].payment_id, results[0].body.paymentId);
    assert.equal(Number(pays[0].amount), 120);
    assert.equal(pays[0].registration, 'r1');
    assert.equal(pays[0].participant, 'p-bob');
    assert.equal(pays[0].is_live, false);
    assert.equal(pays[0].stage, 'dev');
    assert.equal(pays[0].stripe_checkout_session_id, r.body.sessionId);
    const bob = (await rows(w.db, "SELECT * FROM participants WHERE participant_id = 'p-bob'"))[0];
    assert.equal(bob.payment_method_label, 'Visa ending 1881');
    assert.equal(Number((await rows(w.db, "SELECT amount_to_pay FROM vw_registrations WHERE registration_id = 'r1'"))[0].amount_to_pay), 0);
    assert.equal((await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' })).body.error, 'nothing_due');
    const status = await w.call('GET', '/api/stripe/status', null, { as: 'p-bob' });
    assert.equal(status.body.card, 'Visa ending 1881');
  } finally { await w.close(); }
});

T('the doorbell: works behind express.json() and without it; a made-up body, an unknown id and another app\'s event record nothing', async () => {
  for (const jsonFirst of [true, false]) {
    const w = await world(`notify${jsonFirst ? 'json' : 'raw'}`, { jsonFirst });
    try {
      const r = await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
      w.stripe.act.pay(r.body.sessionId);
      // Someone posts a whole made-up event: only its id is read, and Stripe has no such event.
      const forged = await w.call('POST', '/api/stripe/notify', { id: 'evt_madeup', type: 'checkout.session.completed', data: { object: { id: r.body.sessionId, metadata: { effortless_project: 'shop' } } } });
      assert.deepEqual(forged.body, { received: true });
      assert.equal((await w.call('POST', '/api/stripe/notify', { hello: 'x' })).status, 200);
      const foreign = w.stripe.act.foreignEvent();
      assert.equal((await w.call('POST', '/api/stripe/notify', { id: foreign.id })).status, 200);
      assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 0);
      const real = w.stripe.events().find((e) => e.type === 'checkout.session.completed' && e.data.object.id === r.body.sessionId);
      assert.deepEqual((await w.call('POST', '/api/stripe/notify', { id: real.id })).body, { received: true });
      assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 1);
      const ledger = await rows(w.db, 'SELECT event_id, outcome FROM stripe.events ORDER BY handled_at');
      assert.deepEqual(ledger.map((l) => l.outcome), ['not ours', 'recorded']);
      // Stripe failing: 500, so Stripe rings again.
      w.stripe.failNext('GET /v1/events/');
      assert.equal((await w.call('POST', '/api/stripe/notify', { id: real.id })).status, 500);
    } finally { await w.close(); }
  }
});

T('the pull feed: finds a payment nobody reported and a refund made in Stripe\'s dashboard; the cursor is kept; a rebuilt table reads again', async () => {
  const w = await world('feed');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r3' }, { as: 'p-cat' });
    const s = w.stripe.act.pay(r.body.sessionId);
    w.stripe.act.foreignEvent();
    const first = await w.srv.ctx.feed.poll();
    assert.equal(first.failed, 0);
    const pay = (await rows(w.db, 'SELECT * FROM payments'))[0];
    assert.equal(pay.registration, 'r3');
    w.stripe.act.refund(s.payment_intent, 2500);
    await w.srv.ctx.feed.poll();
    const refunds = await rows(w.db, 'SELECT * FROM refunds');
    assert.equal(refunds.length, 1);
    assert.equal(Number(refunds[0].amount), 25);
    assert.equal(refunds[0].payment, pay.payment_id);
    assert.equal(Number((await rows(w.db, 'SELECT refundable_amount FROM vw_payments'))[0].refundable_amount), 75);
    const cursor = (await rows(w.db, "SELECT value FROM stripe.state WHERE name = 'cursor'"))[0].value;
    assert.ok(cursor > 0);
    const asked = w.stripe.requests((q) => q.path === '/v1/events').at(-1);
    assert.ok(Number(asked.query.created.gte) <= cursor, 'asked from the cursor, inclusive');
    assert.ok(asked.query.types.includes('refund.created'));
    // A third poll handles nothing new.
    assert.equal((await w.srv.ctx.feed.poll()).handled, 0);

    // Dev rebuilds: the payments table is made anew and empty. The ledger starts over and the feed records it again.
    await w.db.pool.query('DROP VIEW vw_registrations, vw_payments, vw_refunds; DROP TABLE refunds, payments;');
    const { recordTables } = await import('../server/tables.js');
    const { tableSql, DUE_VIEW } = await import('./project.mjs');
    await w.db.pool.query(tableSql(recordTables(w.db.cfg)) + DUE_VIEW());
    await w.srv.ctx.feed.poll();
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 1);
    assert.equal((await rows(w.db, 'SELECT * FROM refunds')).length, 1);
  } finally { await w.close(); }
});

T('refunds: the owner only, never more than is left, a row of its own, once even when Stripe tells of it too', async () => {
  const w = await world('refund');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    w.stripe.act.pay(r.body.sessionId);
    const { body: paid } = await w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
    const ask = { paymentId: paid.paymentId, amount: 20, attempt: 'attempt-0001', reason: 'Left a day early' };
    assert.equal((await w.call('POST', '/api/stripe/refund', ask, { as: 'p-bob' })).status, 403);
    assert.equal((await w.call('POST', '/api/stripe/refund', ask)).status, 401);
    const one = await w.call('POST', '/api/stripe/refund', ask, { as: 'p-ann' });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.amount, 20);
    const again = await w.call('POST', '/api/stripe/refund', ask, { as: 'p-ann' });
    assert.equal(again.body.refundId, one.body.refundId, 'a second click with the same attempt is the same refund');
    assert.equal(w.stripe.store.refunds.size, 1);
    const tooMuch = await w.call('POST', '/api/stripe/refund', { ...ask, amount: 100.01, attempt: 'attempt-0002' }, { as: 'p-ann' });
    assert.equal(tooMuch.body.error, 'too_much');
    assert.match(tooMuch.body.message, /At most 100 USD/);
    const rest = await w.call('POST', '/api/stripe/refund', { paymentId: paid.paymentId, attempt: 'attempt-0003' }, { as: 'p-ann' });
    assert.equal(rest.body.amount, 100, 'no amount: what is left');
    await w.srv.ctx.feed.poll();
    const refunds = await rows(w.db, 'SELECT * FROM refunds ORDER BY amount');
    assert.deepEqual(refunds.map((x) => Number(x.amount)), [20, 100]);
    assert.ok(refunds.every((x) => x.payment === paid.paymentId && x.status === 'succeeded'));
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 1, 'a refund is never a negative payment');
  } finally { await w.close(); }
});

T('saved card: one click; a second click is the same charge; a card that wants its owner goes to the page; remove forgets it everywhere', async () => {
  const w = await world('saved');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    const custId = session(w, r.body.sessionId).customer;
    const pm = w.stripe.act.savedCard(custId, '4242');
    await w.db.pool.query("UPDATE participants SET stripe_payment_method_id = $1, payment_method_label = 'Visa ending 4242' WHERE participant_id = 'p-bob'", [pm.id]);
    const [a, b] = await Promise.all([
      w.call('POST', '/api/stripe/pay-saved', { row: 'r1' }, { as: 'p-bob' }),
      w.call('POST', '/api/stripe/pay-saved', { row: 'r1' }, { as: 'p-bob' }),
    ]);
    assert.equal(a.body.paid, true, JSON.stringify(a.body));
    assert.equal(b.body.paymentId, a.body.paymentId);
    assert.equal([...w.stripe.store.payment_intents.values()].length, 1, 'charged once');
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 1);
    await w.srv.ctx.feed.poll();
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 1, 'the feed\'s payment_intent.succeeded is the same row');

    await w.db.pool.query("UPDATE registrations SET fee = 200 WHERE registration_id = 'r1'");
    const pm3 = w.stripe.act.savedCard(custId, '3155');
    await w.db.pool.query("UPDATE participants SET stripe_payment_method_id = $1 WHERE participant_id = 'p-bob'", [pm3.id]);
    const sca = await w.call('POST', '/api/stripe/pay-saved', { row: 'r1' }, { as: 'p-bob' });
    assert.equal(sca.status, 402);
    assert.equal(sca.body.error, 'needs_checkout');
    assert.match(sca.body.message, /bank wants you to confirm/);

    assert.equal((await w.call('POST', '/api/stripe/remove-card', {}, { as: 'p-bob' })).body.ok, true);
    assert.ok([...w.stripe.store.payment_methods.values()].every((m) => m.customer !== custId), 'every card detached at Stripe');
    const bob = (await rows(w.db, "SELECT * FROM participants WHERE participant_id = 'p-bob'"))[0];
    assert.equal(bob.stripe_payment_method_id, null);
    assert.equal((await w.call('POST', '/api/stripe/pay-saved', { row: 'r1' }, { as: 'p-bob' })).body.error, 'needs_checkout');
  } finally { await w.close(); }
});

T('receipts: the buyer, the owner, a guest with the page\'s id; nobody else', async () => {
  const w = await world('receipt', { config: { ...ROW_CONFIG, guestCheckout: 'true' } });
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { row: 'r1' });
    const s = w.stripe.act.pay(r.body.sessionId);
    const { body: paid } = await w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
    const url = `/api/stripe/receipt/${paid.paymentId}`;
    assert.equal((await w.call('GET', url)).status, 404, 'a stranger');
    const guest = await w.call('GET', `${url}?session=${r.body.sessionId}`);
    assert.equal(guest.status, 302);
    assert.equal(guest.location, `https://pay.stripe.com/receipts/stub/${s.payment_intent}`);
    assert.equal((await w.call('GET', url, null, { as: 'p-ann' })).status, 302, 'the owner');
    assert.equal((await w.call('GET', url, null, { as: 'p-bob' })).status, 302, 'signed in: row-level security decides (here it lets everyone see)');
  } finally { await w.close(); }
});

T('start: Dev starts and says what is wrong; a published stage with the wrong keys or no database refuses to start', async () => {
  const db = await projectDb('start');
  const stripe = await stubStripe();
  try {
    const dev = await projectServer({ db, stripe, env: { STRIPE_SECRET_KEY: 'sk_live_abc' } });
    assert.equal(dev.started.ok, false);
    assert.match(dev.started.problems.join(' '), /live key; dev needs a test key/);
    const st = await dev.call('GET', '/api/stripe/status', null, { as: 'p-ann' });
    assert.equal(st.body.configured, false);
    assert.match(st.body.problems.join(' '), /live key/);
    assert.equal((await dev.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' })).body.error, 'not_configured');
    await dev.close();

    const beta = await projectServer({ db, stripe, env: { STAGE: 'beta', STRIPE_SECRET_KEY: 'sk_test_wrongkey' }, start: false });
    await assert.rejects(beta.payments.start(), /beta cannot take payments, so the server does not start\. Stripe refused STRIPE_SECRET_KEY on beta/);
    await beta.close();

    const empty = await freshDb('startempty');
    const bare = await projectServer({ db: empty, stripe, env: { STAGE: 'beta' }, start: false });
    await assert.rejects(bare.payments.start(), /no stripe schema yet/);
    await bare.close(); await empty.drop();

    const live = await stubStripe({ key: 'sk_live_abc', livemode: true, account: { charges_enabled: false } });
    const prod = await projectServer({ db, stripe: live, env: { STAGE: 'production', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc' }, start: false });
    await assert.rejects(prod.payments.start(), /charges_enabled is false/);
    await prod.close(); await live.close();
  } finally { await stripe.close(); await db.drop(); }
});

T('the bookkeeping schema: no signed-in request reaches it; a role of its own cannot read it', async () => {
  const db = await projectDb('ledger');
  try {
    await db.pool.query("SELECT stripe.mark('evt_1', 'x', 1, 'ok')");
    assert.equal((await db.pool.query("SELECT stripe.handled('evt_1') AS h")).rows[0].h, true);
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.jwt', '{\"sub\":\"p-bob\"}', true)");
      await assert.rejects(c.query("SELECT stripe.handled('evt_1')"), /the seed's bookkeeping is the server's/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    const role = `${db.name}_app`;
    await db.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'; GRANT CONNECT ON DATABASE ${db.name} TO ${role}`);
    const app = new pg.Client({ connectionString: db.url.replace('://postgres@', `://${role}:pw@`) });
    await app.connect();
    try {
      await assert.rejects(app.query('SELECT * FROM stripe.events'), /permission denied/);
      await assert.rejects(app.query('SELECT * FROM stripe.state'), /permission denied/);
      assert.equal((await app.query("SELECT stripe.handled('evt_1') AS h")).rows[0].h, true, 'the server, connected as the app role, keeps the ledger through the functions');
    } finally { await app.end(); await db.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); }
  } finally { await db.drop(); }
});

T('the doorbell registers itself on a published stage: PW_PUBLIC_URL, else a request\'s Host, only after the address answers as this stage', async () => {
  const http = await import('node:http');
  const db = await projectDb('endpoint');
  const stripe = await stubStripe();
  let base = null;
  // shop.example.test is this server; any other name is someone else's server, which cannot answer the probe.
  const fetchImpl = (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://shop.example.test')) return fetch(u.replace('https://shop.example.test', base), opts);
    if (u.startsWith('https://')) return Promise.resolve(new Response(JSON.stringify({ probe: 'not-yours' }), { status: 200 }));
    return fetch(url, opts);
  };
  const flush = () => new Promise((r) => setTimeout(r, 300));
  try {
    const ep = await new Promise((res) => {
      const st = stripe.store;
      const w = { id: 'we_foreign', object: 'webhook_endpoint', url: 'https://other-app.test/hook', enabled_events: ['*'], metadata: {}, created: 1 };
      st.webhook_endpoints.set(w.id, w); res(w);
    });
    // 1. PW_PUBLIC_URL: on start.
    const a = await projectServer({ db, stripe, env: { STAGE: 'beta', PW_PUBLIC_URL: 'https://shop.example.test/' }, fetchImpl, start: false });
    base = a.base;
    await a.payments.start();
    await flush();
    const ours = [...stripe.store.webhook_endpoints.values()].filter((e) => e.metadata.managed_by === 'effortless');
    assert.equal(ours.length, 1);
    assert.equal(ours[0].url, 'https://shop.example.test/api/stripe/notify');
    assert.deepEqual(ours[0].metadata, { managed_by: 'effortless', effortless_project: 'shop', effortless_stage: 'beta' });
    assert.equal(ours[0].api_version, '2026-03-25.dahlia');
    assert.ok(ours[0].enabled_events.includes('refund.created'));
    assert.equal(ep.url, 'https://other-app.test/hook', 'someone else\'s endpoint is left alone');
    const probe = await a.call('GET', '/api/stripe/notify');
    assert.match(probe.body.probe, /^[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(probe.body).includes(stripe.key));
    await a.close();

    // 2. No PW_PUBLIC_URL: a forged Host is probed and refused; the real one moves our endpoint there.
    stripe.store.webhook_endpoints.get(ours[0].id).url = 'https://old.example.test/api/stripe/notify';
    const b = await projectServer({ db, stripe, env: { STAGE: 'beta' }, fetchImpl, start: false });
    base = b.base;
    await b.payments.start();
    const get = (host) => new Promise((res) => http.get({ host: '127.0.0.1', port: b.port, path: '/api/hello', headers: { host } }, (r) => { r.resume(); r.on('end', res); }));
    await get('evil.example.test'); await flush();
    assert.equal(stripe.store.webhook_endpoints.get(ours[0].id).url, 'https://old.example.test/api/stripe/notify');
    await get('localhost:3000'); await get('10.0.0.5'); await flush();
    await get('shop.example.test'); await flush();
    assert.equal(stripe.store.webhook_endpoints.get(ours[0].id).url, 'https://shop.example.test/api/stripe/notify');
    assert.equal([...stripe.store.webhook_endpoints.values()].filter((e) => e.metadata.managed_by === 'effortless').length, 1);
    await b.close();

    // 3. Dev never registers one.
    const c = await projectServer({ db, stripe, env: { PW_PUBLIC_URL: 'https://shop.example.test' }, fetchImpl });
    await c.call('GET', '/api/hello'); await flush();
    assert.equal(stripe.requests((q) => q.path === '/v1/webhook_endpoints' && q.method === 'POST').length, 1);
    await c.close();
  } finally { await stripe.close(); await db.drop(); }
});

T('Dev whose database is rebuilt after its server started takes payments without a restart', async () => {
  const stripe = await stubStripe();
  const db = await freshDb('rebuiltlater');
  let dev = null;
  try {
    dev = await projectServer({ db, stripe, env: { STAGE: 'dev' }, recheckMs: 0 });
    assert.equal(dev.started.ok, false);
    assert.match(dev.started.problems.join(' '), /no stripe schema yet/);
    assert.equal((await dev.call('GET', '/api/stripe/status', null, { as: 'p-ann' })).body.configured, false);
    await buildProject(db); // the rebuild that builds the seed's ERBCustomizations row in
    const st = await dev.call('GET', '/api/stripe/status', null, { as: 'p-ann' });
    assert.equal(st.body.configured, true, JSON.stringify(st.body.problems));
  } finally { await dev?.close(); await stripe.close(); await db.drop(); }
});
