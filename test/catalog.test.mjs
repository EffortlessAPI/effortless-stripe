// Step 3: the catalog (the rulebook wins), checkout by lookup key, subscriptions and their invoices, the portal,
// the invoices and tax options.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pgAvailable } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { projectDb, projectServer, rows, ROW_CONFIG } from './project.mjs';

const skip = !(await pgAvailable());
const T = (name, fn) => test(name, { skip: skip && 'no Postgres at STRIPE_TEST_PG' }, fn);

const CATALOG = { ...ROW_CONFIG, productsTable: 'Products', pricesTable: 'ProductPrices', editUrl: 'https://my.effortlessapi.com/projects/shop' };
const DATA = `
INSERT INTO products VALUES ('gold', 'Gold membership', 'All of it', true), ('day', 'Day pass', NULL, true), ('old', 'Old thing', NULL, false);
INSERT INTO product_prices VALUES
  ('gold-monthly', 'gold', 'Monthly', 49, 'usd', 'month', NULL, true),
  ('gold-yearly', 'gold', 'Yearly', 490, 'usd', 'year', NULL, true),
  ('day-once', 'day', NULL, 15, 'usd', NULL, NULL, true),
  ('day-broken', 'day', 'Broken', NULL, 'usd', NULL, NULL, true);`;

async function world(name, opts = {}) {
  const db = await projectDb(name, opts.config || CATALOG, { recurring: true });
  await db.pool.query(opts.data ?? DATA);
  const stripe = await stubStripe(opts.stub);
  if (opts.before) await opts.before(stripe);
  const srv = await projectServer({ db, stripe, config: opts.config || CATALOG, ...opts });
  return { db, stripe, srv, call: srv.call, async close() { await srv.close(); await stripe.close(); await db.drop(); } };
}
const ours = (w) => [...w.stripe.store.products.values()].filter((p) => p.metadata.managed_by === 'effortless');
const priceByKey = (w, key) => [...w.stripe.store.prices.values()].find((p) => p.lookup_key === key);

T('sync on start: products and prices made from the rulebook, tagged, sold by lookup key; a broken price is held back and said', async () => {
  const w = await world('sync');
  try {
    assert.equal(w.srv.started.ok, true, JSON.stringify(w.srv.started));
    const gold = w.stripe.store.products.get('ef_shop_dev_gold');
    assert.equal(gold.name, 'Gold membership');
    assert.deepEqual(gold.metadata, { effortless_project: 'shop', effortless_stage: 'dev', managed_by: 'effortless', effortless_id: 'gold', edit_in: 'https://my.effortlessapi.com/projects/shop' });
    assert.equal(w.stripe.store.products.get('ef_shop_dev_old').active, false);
    const monthly = priceByKey(w, 'shop.dev.gold-monthly');
    assert.equal(monthly.unit_amount, 4900);
    assert.deepEqual([monthly.recurring.interval, monthly.recurring.interval_count], ['month', 1]);
    assert.equal(priceByKey(w, 'shop.dev.day-once').recurring, null);
    assert.equal(priceByKey(w, 'shop.dev.day-broken'), undefined);
    const report = (await rows(w.db, "SELECT value FROM stripe.state WHERE name = 'sync_report'"))[0].value;
    assert.match(report.lines.map((l) => l.says).join('\n'), /Day pass price day-broken has no amount: not offered until fixed in the rulebook\./);
    assert.match(report.lines.map((l) => l.says).join('\n'), /Gold membership \(Monthly\): \$49\.00 every month, added to Stripe\./);

    // Again: nothing to do.
    const again = await w.call('POST', '/api/stripe/sync', {}, { as: 'p-ann' });
    assert.deepEqual(again.body.lines.filter((l) => l.kind !== 'problem'), []);
    assert.equal((await w.call('POST', '/api/stripe/sync', {}, { as: 'p-bob' })).status, 403);
    const cat = await w.call('GET', '/api/stripe/catalog');
    assert.deepEqual(cat.body.products.map((p) => [p.id, p.prices.map((x) => x.id)]), [['day', ['day-broken', 'day-once']], ['gold', ['gold-monthly', 'gold-yearly']]]);
  } finally { await w.close(); }
});

T('the rulebook wins: a dashboard edit is put back (at once through the feed, and at the next sync); a rulebook edit is said as one', async () => {
  const foreign = { id: 'prod_owners_own', object: 'product', name: 'Owner\'s mug', active: true, metadata: {}, created: 1 };
  const w = await world('wins', { before: (s) => s.store.products.set(foreign.id, foreign) });
  try {
    w.stripe.act.editProduct('ef_shop_dev_gold', { name: 'Gold (SALE)' });
    w.stripe.act.editPrice(priceByKey(w, 'shop.dev.day-once').id, { active: false });
    await w.srv.ctx.feed.poll();
    assert.equal(w.stripe.store.products.get('ef_shop_dev_gold').name, 'Gold membership');
    assert.equal(priceByKey(w, 'shop.dev.day-once').active, true);
    const said = (await rows(w.db, "SELECT value FROM stripe.state WHERE name = 'sync_report'"))[0].value.lines.map((l) => l.says).join('\n');
    assert.match(said, /Gold membership: title was changed in Stripe \("Gold \(SALE\)"\); set back to "Gold membership"\. Change it in the rulebook instead\./);
    assert.match(said, /Day pass: was archived in Stripe; set back \(on sale\)/);

    // The rulebook changes: a new title, a new amount, a product gone.
    await w.db.pool.query("UPDATE products SET title = 'Gold' WHERE product_id = 'gold'; UPDATE product_prices SET amount = 59 WHERE product_price_id = 'gold-monthly'; DELETE FROM product_prices WHERE product = 'day'; DELETE FROM products WHERE product_id = 'day';");
    const oldMonthly = priceByKey(w, 'shop.dev.gold-monthly');
    const r = await w.call('POST', '/api/stripe/sync', {}, { as: 'p-ann' });
    const text = r.body.lines.map((l) => l.says).join('\n');
    assert.match(text, /Gold: title changed in the rulebook; Stripe updated to "Gold"\./);
    assert.match(text, /Gold \(Monthly\): \$49\.00 every month -> \$59\.00 every month\. A new price at Stripe; subscriptions on the old one keep it until they end\./);
    assert.match(text, /Day pass: no longer in the rulebook; archived at Stripe/);
    const newMonthly = priceByKey(w, 'shop.dev.gold-monthly');
    assert.equal(newMonthly.unit_amount, 5900);
    assert.notEqual(newMonthly.id, oldMonthly.id);
    assert.equal(w.stripe.store.prices.get(oldMonthly.id).active, false, 'the old price archived');
    assert.equal(w.stripe.store.prices.get(oldMonthly.id).lookup_key, null, 'the lookup key moved');
    assert.equal(w.stripe.store.products.get('ef_shop_dev_day').active, false);
    assert.deepEqual(w.stripe.store.products.get('prod_owners_own'), foreign, 'the owner\'s own product is never touched');
    assert.equal(ours(w).length, 3);
  } finally { await w.close(); }
});

T('checkout by price: found by lookup key, made if missing; not for sale is a sentence, never Stripe\'s "no such price"', async () => {
  const w = await world('buy');
  try {
    // Someone took the lookup key off in the dashboard: checkout makes the price again.
    w.stripe.act.editPrice(priceByKey(w, 'shop.dev.day-once').id, { lookup_key: null });
    const r = await w.call('POST', '/api/stripe/checkout', { price: 'day-once', quantity: 3 }, { as: 'p-bob' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = w.stripe.store.checkout_sessions.get(r.body.sessionId);
    assert.equal(s.mode, 'payment');
    assert.equal(s.amount_total, 4500);
    assert.equal(s.line_items[0].price, priceByKey(w, 'shop.dev.day-once').id);
    for (const price of ['day-broken', 'nope', 'old']) {
      const no = await w.call('POST', '/api/stripe/checkout', { price }, { as: 'p-bob' });
      assert.equal(no.status, 404); assert.equal(no.body.message, 'This is not for sale.');
    }
    await w.db.pool.query("UPDATE product_prices SET is_active = false WHERE product_price_id = 'gold-yearly'");
    assert.equal((await w.call('POST', '/api/stripe/checkout', { price: 'gold-yearly' }, { as: 'p-bob' })).body.error, 'not_sold');

    w.stripe.act.pay(r.body.sessionId);
    const done = await w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
    assert.equal(done.body.paid, true);
    const pay = (await rows(w.db, 'SELECT * FROM payments'))[0];
    assert.equal(pay.product_price, 'day-once');
    assert.equal(pay.quantity, 3);
    assert.equal(Number(pay.amount), 45);
    assert.equal(pay.registration, null);
    assert.equal(pay.description, 'Day pass');
  } finally { await w.close(); }
});

T('subscriptions: made, paid, renewed, cancelled; each period a payment from its PaymentIntent; the app\'s tables say who has one', async () => {
  const w = await world('subs');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { price: 'gold-monthly' }, { as: 'p-bob' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = w.stripe.store.checkout_sessions.get(r.body.sessionId);
    assert.equal(s.mode, 'subscription');
    assert.equal(s.subscription_data.metadata.effortless_price, 'gold-monthly');
    w.stripe.act.pay(r.body.sessionId);
    const done = await w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
    assert.equal(done.body.paid, true);
    await w.srv.ctx.feed.poll();
    let sub = (await rows(w.db, 'SELECT * FROM vw_subscriptions'))[0];
    assert.equal(sub.status, 'active'); assert.equal(sub.is_active, true);
    assert.equal(sub.participant, 'p-bob'); assert.equal(sub.product_price, 'gold-monthly');
    assert.ok(new Date(sub.current_period_end) > new Date());
    let pays = await rows(w.db, 'SELECT * FROM payments ORDER BY paid_at');
    assert.equal(pays.length, 1);
    assert.equal(pays[0].subscription, sub.subscription_id);
    assert.match(pays[0].payment_id, /^pay-pi_/);
    assert.match(pays[0].stripe_invoice_id, /^in_/);

    const end1 = sub.current_period_end;
    w.stripe.act.renew(sub.subscription_id);
    w.stripe.act.cancel(sub.subscription_id, { atPeriodEnd: true });
    await w.srv.ctx.feed.poll();
    sub = (await rows(w.db, 'SELECT * FROM vw_subscriptions'))[0];
    assert.ok(new Date(sub.current_period_end) > new Date(end1));
    assert.equal(sub.cancel_at_period_end, true);
    pays = await rows(w.db, 'SELECT * FROM payments ORDER BY paid_at');
    assert.equal(pays.length, 2);
    // A refund of a period, from the owner page, finds its payment like any other.
    const ref = await w.call('POST', '/api/stripe/refund', { paymentId: pays[1].payment_id, attempt: 'attempt-sub1' }, { as: 'p-ann' });
    assert.equal(ref.body.amount, 49);
    w.stripe.act.cancel(sub.subscription_id);
    await w.srv.ctx.feed.poll();
    sub = (await rows(w.db, 'SELECT * FROM vw_subscriptions'))[0];
    assert.equal(sub.status, 'canceled'); assert.equal(sub.is_active, false); assert.ok(sub.ended_at);

    const portal = await w.call('POST', '/api/stripe/portal', {}, { as: 'p-bob' });
    assert.match(portal.body.url, /^https:\/\/billing\.stripe\.com\//);
    await w.call('POST', '/api/stripe/portal', {}, { as: 'p-bob' });
    assert.equal(w.stripe.store.billing_portal_configurations.size, 1, 'the seed\'s portal configuration, made once');
    assert.equal((await w.call('POST', '/api/stripe/portal', {}, { as: 'p-cat' })).body.error, 'no_customer');
  } finally { await w.close(); }
});

T('invoices and tax, when the owner chose them', async () => {
  const w = await world('options', { config: { ...CATALOG, documents: 'invoices', collectTax: 'true', brandName: 'Retreat Co' } });
  try {
    const one = await w.call('POST', '/api/stripe/checkout', { price: 'day-once' }, { as: 'p-bob' });
    const s1 = w.stripe.store.checkout_sessions.get(one.body.sessionId);
    assert.equal(s1.invoice_creation.enabled, true);
    assert.equal(s1.automatic_tax.enabled, true);
    assert.equal(s1.branding_settings.display_name, 'Retreat Co');
    const row = await w.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    assert.equal(w.stripe.store.checkout_sessions.get(row.body.sessionId).invoice_creation.enabled, true);
    w.stripe.act.pay(one.body.sessionId);
    const done = await w.call('POST', '/api/stripe/confirm', { sessionId: one.body.sessionId });
    const rec = await w.call('GET', `/api/stripe/receipt/${done.body.paymentId}`, null, { as: 'p-bob' });
    assert.equal(rec.status, 302);
    assert.match(rec.location, /^https:\/\/invoice\.stripe\.com\//, 'with invoices, the receipt is the invoice');
  } finally { await w.close(); }
});

T('a published stage whose catalog cannot be synced does not start; Dev starts and says why', async () => {
  const db = await projectDb('syncfail', CATALOG, { recurring: true });
  await db.pool.query(DATA);
  const stripe = await stubStripe();
  const rk = stripe.restrictedKey('rk_test_noproducts', ['POST /v1/products']);
  try {
    const beta = await projectServer({ db, stripe, config: CATALOG, env: { STAGE: 'beta', STRIPE_SECRET_KEY: rk }, start: false });
    await assert.rejects(beta.payments.start(), /beta cannot take payments.*Gold membership: not synced \(the key may not change products or prices/);
    await beta.close();
    const dev = await projectServer({ db, stripe, config: CATALOG, env: { STRIPE_SECRET_KEY: rk } });
    assert.equal(dev.started.ok, false);
    assert.match(dev.started.problems.join(' '), /rak_products_write/);
    await dev.close();
  } finally { await stripe.close(); await db.drop(); }
});

T('a catalog purchase keeps the card; then one click buys with it, a double click is one charge, a subscription still goes to the page', async () => {
  const w = await world('buysaved');
  try {
    const r = await w.call('POST', '/api/stripe/checkout', { price: 'day-once' }, { as: 'p-bob' });
    const s = w.stripe.store.checkout_sessions.get(r.body.sessionId);
    assert.ok(s.saved_payment_method_options, 'a one-time purchase offers to keep the card');
    assert.equal(s.metadata.effortless_save_card, '1');
    const sub = await w.call('POST', '/api/stripe/checkout', { price: 'gold-monthly' }, { as: 'p-bob' });
    assert.equal(w.stripe.store.checkout_sessions.get(sub.body.sessionId).saved_payment_method_options, null, 'a subscription keeps its own card');
    w.stripe.act.pay(r.body.sessionId, { save: true });
    assert.equal((await w.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId })).body.paid, true);
    assert.equal((await w.call('GET', '/api/stripe/status', null, { as: 'p-bob' })).body.card, 'Visa ending 4242');

    const buy = { price: 'day-once', quantity: 2, attempt: 'attempt-0001' };
    const [a, b] = await Promise.all([w.call('POST', '/api/stripe/pay-saved', buy, { as: 'p-bob' }), w.call('POST', '/api/stripe/pay-saved', buy, { as: 'p-bob' })]);
    assert.equal(a.body.paid, true, JSON.stringify(a.body));
    assert.equal(a.body.amount, 30);
    assert.equal(b.body.paymentId, a.body.paymentId, 'a double click is the same charge');
    const saved = (await rows(w.db, `SELECT * FROM payments WHERE stripe_checkout_session_id IS NULL`));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].product_price, 'day-once'); assert.equal(saved[0].quantity, 2); assert.equal(Number(saved[0].amount), 30);
    await w.srv.ctx.feed.poll();
    assert.equal((await rows(w.db, 'SELECT * FROM payments WHERE stripe_checkout_session_id IS NULL')).length, 1, 'the feed records it once');

    const again = await w.call('POST', '/api/stripe/pay-saved', { ...buy, attempt: 'attempt-0002' }, { as: 'p-bob' });
    assert.notEqual(again.body.paymentId, a.body.paymentId, 'the next purchase is a charge of its own');
    assert.equal((await w.call('POST', '/api/stripe/pay-saved', { price: 'day-once' }, { as: 'p-bob' })).body.error, 'attempt_required');
    assert.equal((await w.call('POST', '/api/stripe/pay-saved', { price: 'gold-monthly', attempt: 'attempt-0003' }, { as: 'p-bob' })).body.error, 'needs_checkout');
    assert.equal((await w.call('POST', '/api/stripe/pay-saved', { price: 'day-once', attempt: 'attempt-0004' })).status, 401, 'a guest has no saved card');
  } finally { await w.close(); }
});

T('<stripe-card>: change the card with no payment, then forget it', async () => {
  const w = await world('cardpage');
  try {
    const r = await w.call('POST', '/api/stripe/card', {}, { as: 'p-bob' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = w.stripe.store.checkout_sessions.get(r.body.sessionId);
    assert.equal(s.mode, 'setup'); assert.equal(s.currency ?? 'usd', 'usd'); assert.ok(s.customer);
    w.stripe.act.setup(r.body.sessionId, { last4: '1881' });
    const kept = await w.call('POST', '/api/stripe/card-saved', { sessionId: r.body.sessionId }, { as: 'p-bob' });
    assert.equal(kept.body.saved, true, JSON.stringify(kept.body));
    assert.equal(kept.body.card, 'Visa ending 1881');
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 0, 'saving a card pays nothing');
    assert.equal((await w.call('GET', '/api/stripe/status', null, { as: 'p-bob' })).body.card, 'Visa ending 1881');
    await w.srv.ctx.feed.poll();
    assert.equal((await rows(w.db, 'SELECT * FROM payments')).length, 0, 'nor does its event');

    assert.equal((await w.call('POST', '/api/stripe/remove-card', {}, { as: 'p-bob' })).status, 200);
    assert.equal((await w.call('GET', '/api/stripe/status', null, { as: 'p-bob' })).body.card, null);
    assert.equal((await w.call('POST', '/api/stripe/card', {})).status, 401, 'a guest has no card to change');
  } finally { await w.close(); }
});
