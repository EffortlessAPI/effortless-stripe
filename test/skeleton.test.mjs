// Step 1: the settings, the stage's keys, and the Stripe client against the stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { config, pgAvailable, freshDb } from './helpers.mjs';
import { readKeys, modeOfKey } from '../server/keys.js';
import { stripeClient, encodeForm } from '../server/stripe-api.js';
import { stubStripe } from './stub-stripe.mjs';

test('config: the defaults, then the answers; the sign-in seed fills the people and the owner role', () => {
  const plain = config();
  assert.equal(plain.paymentsTable, 'Payments');
  assert.equal(plain.guestCheckout, false);
  assert.equal(plain.savedCards, true);
  assert.deepEqual(plain.liveStages, ['production']);
  assert.equal(plain.projectName, 'shop');
  assert.equal(plain.signInSeed, false);
  assert.equal(plain.peopleTable, '');

  const both = config({ guestCheckout: 'true', payTable: 'Registrations', payAmountField: 'AmountToPay' },
    { signIn: { usersTable: 'Participants', userKeyField: 'ParticipantId', emailField: 'Email', adminRole: 'office' } });
  assert.equal(both.guestCheckout, true);
  assert.equal(both.peopleTable, 'Participants');
  assert.equal(both.peopleKeyField, 'ParticipantId');
  assert.equal(both.peopleEmailField, 'Email');
  assert.equal(both.ownerRole, 'office');
  assert.equal(both.signInSeed, true);

  // A question the CLI never answered still reads $key$: the default stands.
  assert.equal(config({ paymentsTable: ['', 'paymentsTable', ''].join('$') }).paymentsTable, 'Payments');
  // The sign-in seed's own defaults when its answers are unanswered tokens.
  assert.equal(config({}, { signIn: { usersTable: '$usersTable$' } }).peopleTable, 'AppUsers');
});

test('config: refuses what cannot work, in words', () => {
  assert.throws(() => config({ payTable: 'Registrations' }), /payAmountField/);
  assert.throws(() => config({ productsTable: 'Products' }), /go together/);
  assert.throws(() => config({ payTable: 'vw_x;drop' , payAmountField: 'A' }), /rulebook name/);
  assert.throws(() => config({ documents: 'pdf' }), /receipts or invoices/);
  assert.throws(() => config({ liveStages: 'production,dev' }), /Dev never takes real money/);
  assert.throws(() => config({ successPath: '//evil.test' }), /one \//);
  assert.throws(() => config({ bogus: 1 }), /unknown setting/);
});

test('keys: test keys everywhere but the live stages; a wrong one is named with its stage', () => {
  const cfg = config();
  const T = { STRIPE_SECRET_KEY: 'rk_test_abc123', STRIPE_PUBLISHABLE_KEY: 'pk_test_abc123' };
  const L = { STRIPE_SECRET_KEY: 'sk_live_abc123', STRIPE_PUBLISHABLE_KEY: 'pk_live_abc123' };
  assert.deepEqual(readKeys(cfg, T).problems, []);
  assert.equal(readKeys(cfg, T).restricted, true);
  assert.deepEqual(readKeys(cfg, { ...T, STAGE: 'beta' }).problems, []);
  assert.deepEqual(readKeys(cfg, { ...L, STAGE: 'production' }).problems, []);
  assert.equal(readKeys(cfg, { ...L, STAGE: 'production' }).live, true);

  const liveInDev = readKeys(cfg, L);
  assert.equal(liveInDev.secret, null);
  assert.match(liveInDev.problems[0], /STRIPE_SECRET_KEY in the Dev stage's Secrets is a live key; dev needs a test key/);
  const testInProd = readKeys(cfg, { ...T, STAGE: 'Production' });
  assert.match(testInProd.problems.join(' '), /production stage's Secrets is a test key; production needs a live key \(production takes real money\)/);
  const mixed = readKeys(cfg, { STRIPE_SECRET_KEY: 'sk_test_1', STRIPE_PUBLISHABLE_KEY: 'pk_live_1' });
  assert.equal(mixed.secret, 'sk_test_1');
  assert.equal(mixed.publishable, null);
  assert.match(readKeys(cfg, {}).problems.join(' '), /STRIPE_SECRET_KEY is missing: put the test secret key .* https:\/\/dashboard.stripe.com\/test\/apikeys in the Dev stage's Secrets/);
  assert.match(readKeys(cfg, { STRIPE_SECRET_KEY: 'whsec_x', STRIPE_PUBLISHABLE_KEY: 'pk_test_1' }).problems[0], /not a Stripe secret key/);
  assert.equal(modeOfKey('pk_live_x'), 'live');
});

test('encodeForm: nested objects and arrays the way Stripe reads them', () => {
  const f = encodeForm({ a: 1, b: { c: 'x', d: [{ e: 2 }, 'y'] }, skip: undefined, nul: null }).toString();
  assert.equal(decodeURIComponent(f), 'a=1&b[c]=x&b[d][0][e]=2&b[d][1]=y');
});

test('the client: version pinned, idempotency, pages followed, errors with status and permission', async () => {
  const s = await stubStripe();
  try {
    const st = stripeClient({ key: s.key, version: '2026-03-25.dahlia', base: s.base });
    const c1 = await st.post('/customers', { email: 'a@b.test', metadata: { x: '1' } }, 'same-key');
    const c2 = await st.post('/customers', { email: 'other@b.test' }, 'same-key');
    assert.equal(c1.id, c2.id, 'the same idempotency key is the same answer');
    assert.ok(s.requests().every((r) => r.version === '2026-03-25.dahlia'));
    for (let i = 0; i < 230; i++) await st.post('/customers', { email: `p${i}@b.test` });
    const events = await st.all('/events', { types: ['customer.created'] });
    assert.equal(events.length, 231);
    assert.equal(s.requests((r) => r.path === '/v1/events').length, 3);

    await assert.rejects(st.get('/customers/cus_nope'), (e) => e.status === 404 && e.missing && /No such customer/.test(e.message));
    const bad = stripeClient({ key: 'sk_test_wrong', base: s.base });
    await assert.rejects(bad.get('/account'), (e) => e.status === 401 && /Invalid API Key/.test(e.message));
    const rk = stripeClient({ key: s.restrictedKey('rk_test_r', ['POST /v1/products']), base: s.base });
    await assert.rejects(rk.post('/products', { name: 'x' }), (e) => e.permission && /rak_products_write/.test(e.message));
    assert.equal((await rk.get('/account')).id, 'acct_stub');
    const down = stripeClient({ key: 'sk_test_x', base: 'http://127.0.0.1:9/v1', timeoutMs: 2000 });
    await assert.rejects(down.get('/account'), (e) => e.unreachable && e.status === 0);
  } finally { await s.close(); }
});

test('the test database is reachable (STRIPE_TEST_PG)', async (t) => {
  if (!(await pgAvailable())) return t.skip('no Postgres at STRIPE_TEST_PG');
  const db = await freshDb('skeleton');
  try { assert.equal((await db.pool.query('SELECT 1 AS one')).rows[0].one, 1); } finally { await db.drop(); }
});
