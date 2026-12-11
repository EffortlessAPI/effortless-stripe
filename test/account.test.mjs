// Step 4: the Stripe account check, the fee words with their sources, the owner page's data, the doctor.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pgAvailable, config, configDir, ROOT } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { projectDb, projectServer, ROW_CONFIG } from './project.mjs';
import { accountCheck, doorbellGate } from '../server/account.js';
import { readKeys } from '../server/keys.js';
import { physical } from '../server/names.js';
import { stripeClient } from '../server/stripe-api.js';
import { FEES, feesFor } from '../server/fees.js';
import { doctor } from '../scripts/doctor.mjs';

const skip = !(await pgAvailable());
const T = (name, fn) => test(name, { skip: skip && 'no Postgres at STRIPE_TEST_PG' }, fn);

const ctxFor = (stripe, overrides = {}, env = {}) => {
  const cfg = config({ ...ROW_CONFIG, ...overrides });
  const keys = readKeys(cfg, { STRIPE_SECRET_KEY: stripe.key, STRIPE_PUBLISHABLE_KEY: stripe.key.includes('live') ? 'pk_live_x' : 'pk_test_x', ...env });
  return { cfg, keys, stage: keys.stage, live: keys.live, n: physical(cfg), catalog: cfg.pricesTable ? {} : null,
    client: keys.secret ? stripeClient({ key: keys.secret, version: cfg.stripeVersion, base: stripe.base }) : null };
};

test('fees: every one has its source and the day it was read; nothing says "not activated"', () => {
  for (const k of ['card', 'subscriptions', 'invoices', 'tax']) {
    assert.match(FEES[k].source, /^https:\/\/stripe\.com\//);
    assert.match(FEES[k].says, /\d/);
  }
  assert.match(FEES.checked, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(feesFor({}).lines.map((l) => l.what), ['card']);
  assert.deepEqual(feesFor({ recurring: true, invoices: true, tax: true, country: 'DE' }).lines.map((l) => l.what), ['card', 'subscriptions', 'invoices', 'tax']);
  assert.match(feesFor({ country: 'DE' }).note, /Your account is in DE/);
  for (const f of fs.readdirSync(path.join(ROOT, 'server'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'server', f), 'utf8').replace(/never says "not activated"/, ''), /not activated/i, f);
  }
});

test('the account check: the account, tax, payment methods, every call probed, and what the owner\'s choices cost', async () => {
  const s = await stubStripe();
  try {
    const plain = await accountCheck(ctxFor(s), { recurring: false });
    assert.equal(plain.ready, true, JSON.stringify(plain.refusals));
    assert.deepEqual(plain.account, { id: 'acct_stub', name: 'Stub Shop', country: 'US', currency: 'usd', chargesEnabled: true, detailsSubmitted: true, payoutsEnabled: true });
    assert.deepEqual(plain.paymentMethods, ['card', 'link']);
    assert.ok(plain.permissions.every((p) => p.ok));
    assert.ok(!plain.permissions.some((p) => /products/.test(p.call)), 'no catalog, no catalog calls');
    assert.equal(s.store.customers.size + s.store.checkout_sessions.size + s.store.payment_intents.size, 0, 'the probes changed nothing');

    const all = await accountCheck(ctxFor(s, { productsTable: 'Products', pricesTable: 'ProductPrices', documents: 'invoices', collectTax: 'true' }), { recurring: true });
    const warn = all.warnings.join('\n');
    assert.match(warn, /Tax is on, but Stripe Tax is not set up yet .*checkout runs without tax until it is/);
    assert.match(warn, /Stripe Billing adds 0\.7% .*Nothing to turn on: Stripe Billing works on every account\./);
    assert.match(warn, /Stripe Invoicing adds 0\.4%/);
    assert.deepEqual(all.fees.lines.map((l) => l.what), ['card', 'subscriptions', 'invoices', 'tax']);
    assert.ok(all.permissions.some((p) => p.call === 'POST /v1/products/ef_effortless_probe'));
    assert.equal(all.ready, true);

    s.state.tax.status = 'active';
    assert.match((await accountCheck(ctxFor(s, { collectTax: 'true' }), { recurring: false })).warnings.join(' '), /no tax registration yet/);
    s.state.taxRegistrations.push({ id: 'taxreg_1', object: 'tax.registration', country: 'US', country_options: { us: { state: 'CA' } }, status: 'active', created: 1 });
    const taxed = await accountCheck(ctxFor(s, { collectTax: 'true' }), { recurring: false });
    assert.deepEqual(taxed.tax, { status: 'active', registrations: ['US-CA'], readable: true });
    assert.ok(!taxed.warnings.some((w) => /Tax/.test(w)));
  } finally { await s.close(); }
});

test('the account check: a restricted key\'s missing permission is named; the doorbell\'s is only a warning; a live account that cannot charge refuses', async () => {
  const s = await stubStripe();
  try {
    const rk = s.restrictedKey('rk_test_limited', ['POST /v1/products', 'POST /v1/webhook_endpoints', 'GET /v1/tax']);
    const c = ctxFor({ ...s, key: rk }, { productsTable: 'Products', pricesTable: 'ProductPrices', collectTax: 'true' });
    const r = await accountCheck(c, { recurring: false });
    assert.equal(r.ready, false);
    assert.match(r.refusals.join('\n'), /The key may not POST \/v1\/products\/ef_effortless_probe \(the catalog sync\): give the restricted key "Products: Write"/);
    assert.match(r.warnings.join('\n'), /the pull feed alone records payments.*Webhook Endpoints: Write/);
    assert.match(r.warnings.join('\n'), /may not read the tax settings/);
  } finally { await s.close(); }
  const live = await stubStripe({ key: 'sk_live_k', livemode: true, account: { charges_enabled: false, details_submitted: false } });
  try {
    const r = await accountCheck(ctxFor(live, {}, { STAGE: 'production' }), { recurring: false });
    assert.match(r.refusals.join(' '), /The live account cannot take payments yet/);
  } finally { await live.close(); }
});

T('the owner page\'s data: the owner only; the key masked; what Stripe reported, from the app\'s own tables', async () => {
  const db = await projectDb('owner');
  const stripe = await stubStripe({ key: 'sk_test_0123456789abcdefWXYZ' });
  const srv = await projectServer({ db, stripe });
  try {
    const r = await srv.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p-bob' });
    stripe.act.pay(r.body.sessionId);
    await srv.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
    assert.equal((await srv.call('GET', '/api/stripe/owner', null, { as: 'p-bob' })).status, 403);
    assert.equal((await srv.call('GET', '/api/stripe/owner')).status, 401);
    const o = await srv.call('GET', '/api/stripe/owner', null, { as: 'p-ann' });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.equal(o.body.keys.secret, 'sk_test_...WXYZ');
    assert.ok(!JSON.stringify(o.body).includes('0123456789abcdef'), 'the key itself never leaves the server');
    assert.equal(o.body.check.ready, true);
    assert.equal(o.body.payments.length, 1);
    assert.equal(o.body.payments[0].registration, 'r1');
    assert.equal(o.body.customers[0].payments, 1);
    assert.equal(o.body.dashboard, 'https://dashboard.stripe.com/test/');
    assert.deepEqual(o.body.disputes, []);
    // A dispute of this app's payment is shown and linked to Stripe; one of another app on the account is not.
    const pi = o.body.payments[0].stripe_payment_intent_id;
    const d = stripe.act.dispute(pi);
    stripe.store.disputes.set('dp_other', { ...d, id: 'dp_other', payment_intent: 'pi_someone_else' });
    const o2 = (await srv.call('GET', '/api/stripe/owner', null, { as: 'p-ann' })).body;
    assert.equal(o2.disputes.length, 1, JSON.stringify(o2.disputes));
    assert.equal(o2.disputes[0].paymentId, o.body.payments[0].payment_id);
    assert.equal(o2.disputes[0].status, 'needs_response');
    assert.equal(o2.disputes[0].link, `https://dashboard.stripe.com/test/disputes/${d.id}`);
  } finally { await srv.close(); await stripe.close(); await db.drop(); }
});

test('the doctor: what is wired and what is not, each with the fix; the account when this shell has the key', async () => {
  const dir = configDir(ROW_CONFIG, { signIn: { usersTable: 'Participants', userKeyField: 'ParticipantId', emailField: 'Email', adminRole: 'office', protect: '/api', publicPaths: '/api/server/health' } });
  const server = path.join(dir, '..', 'src');
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(server, 'server.js'), 'app.use(signIn.middleware);\napp.listen(3000);\n');
  const none = await doctor({ seedDir: dir, cwd: dir, env: {} });
  const byId = Object.fromEntries(none.checks.map((c) => [c.id, c]));
  assert.equal(none.ok, false);
  assert.match(byId.server.fix, /stripePayments\(\{ pool, signIn \}\)/);
  assert.match(byId.start.fix, /await payments.start\(\);/);
  assert.match(byId.public.fix, /publicPaths=<what it has>,\/api\/stripe/);
  assert.match(byId.keys.fix, /Settings > Secrets .*never in a chat/);

  fs.writeFileSync(path.join(server, 'server.js'), 'const payments = stripePayments({ pool, signIn });\napp.use(signIn.middleware);\napp.use(payments.middleware);\nawait payments.start();\n');
  fs.writeFileSync(path.join(dir, '..', 'magic-links', 'magic-links.config.json'), JSON.stringify({ usersTable: 'Participants', userKeyField: 'ParticipantId', emailField: 'Email', adminRole: 'office', protect: '/api', publicPaths: '/api/server/health,/api/stripe' }));
  const s = await stubStripe();
  try {
    const wired = await doctor({ seedDir: dir, cwd: dir, env: { STRIPE_SECRET_KEY: s.key, STRIPE_PUBLISHABLE_KEY: 'pk_test_x' }, apiBase: s.base });
    const failing = wired.checks.filter((c) => !c.ok).map((c) => c.id);
    assert.deepEqual(failing, ['rulebook'], JSON.stringify(wired.checks, null, 1));
    assert.match(wired.checks.find((c) => c.id === 'account').says, /Stripe account Stub Shop \(US, USD\): can take payments/);
  } finally { await s.close(); }
});

test('the access-code gate: Stripe\'s doorbell must be among PW_PUBLIC_PATHS on a gated stage; Dev and the sign-in seed have no gate', () => {
  const at = (stage, env, signedIn = false) => doorbellGate({ stage, signedIn, env });
  assert.equal(at('dev', { PW_ACCESS_CODE: 'x' }), null);
  assert.equal(at('production', {}), null, 'no access code: nothing in the way');
  assert.equal(at('production', { PW_ACCESS_CODE: 'x' }, true), null, 'the sign-in seed replaces the gate');
  assert.equal(at('production', { PW_ACCESS_CODE: 'x', PW_PUBLIC_PATHS: '/api/server/health,/api/stripe/notify' }), null);
  assert.equal(at('beta', { PW_ACCESS_CODE: 'x', PW_PUBLIC_PATHS: '/api/stripe' }), null, 'a prefix covers it');
  assert.match(at('beta', { PW_ACCESS_CODE: 'x', PW_PUBLIC_PATHS: '/api/server/health' }), /does not let \/api\/stripe\/notify through.*recorded by the feed/);
  assert.match(at('beta', { PW_ACCESS_CODE: 'x' }), /does not say which paths stay open/);
  assert.ok(at('beta', { PW_ACCESS_CODE: 'x', PW_PUBLIC_PATHS: '/api/str' }), 'whole path segments, as the gate matches them');
});
