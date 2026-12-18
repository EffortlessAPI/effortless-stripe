// A stage published before it has its keys: PW_SEEDS_WAITING names this seed, and the seed is off and nothing else.
// No Postgres needed: a waiting seed must not touch the database, so the pool here counts what is asked of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { configDir } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { stripePayments } from '../server/index.js';
import { seedsWaiting, isWaiting, MANIFEST } from '../server/config.js';
import { ROW_CONFIG, listen } from './project.mjs';

const countingPool = () => {
  const asked = [];
  const refuse = async (sql) => { asked.push(sql); throw new Error('no database here'); };
  return { asked, query: refuse, connect: refuse };
};
const recorder = () => {
  const lines = [];
  return { lines, log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')) };
};

async function serve({ env, stripe, pool = countingPool(), log = recorder() }) {
  const payments = stripePayments({ pool, dir: configDir(ROW_CONFIG), env, apiBase: stripe?.base, log, feedEveryMs: 3600000 });
  const app = express();
  app.use(express.json());
  app.use(payments.middleware);
  app.get('/api/hello', (_q, r) => r.json({ ok: true }));
  const server = http.createServer(app);
  const base = `http://127.0.0.1:${await listen(server)}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let parsed = text; try { parsed = JSON.parse(text); } catch { /* html or js */ }
    return { status: r.status, body: parsed };
  };
  return { payments, pool, log, base, call, close: () => { payments.stop(); server.close(); } };
}

test('PW_SEEDS_WAITING: a comma-separated list of seed ids, each trimmed; only this seed\'s own id counts', () => {
  assert.equal(MANIFEST.seed.id, 'effortless-stripe');
  assert.deepEqual(seedsWaiting({ PW_SEEDS_WAITING: ' other , effortless-stripe ,, ' }), ['other', 'effortless-stripe']);
  assert.equal(isWaiting({ PW_SEEDS_WAITING: 'other, effortless-stripe' }), true);
  assert.equal(isWaiting({ PW_SEEDS_WAITING: 'other,effortless-stripe' }), true);
  assert.equal(isWaiting({ PW_SEEDS_WAITING: 'effortless-stripe' }), true);
  assert.equal(isWaiting({ PW_SEEDS_WAITING: 'other,effortless-stripe-2' }), false);
  assert.equal(isWaiting({ PW_SEEDS_WAITING: '' }), false);
  assert.equal(isWaiting({}), false);
  assert.equal(MANIFEST.platform.canWait, true);
  assert.ok(MANIFEST.platform.env.PW_SEEDS_WAITING);
});

test('waiting on a published stage with no keys: start resolves, says so once, and every route answers 503 in words', async () => {
  const w = await serve({ env: { STAGE: 'production', PW_SEEDS_WAITING: 'other, effortless-stripe' } });
  try {
    const r = await w.payments.start();
    assert.equal(r.waiting, true);
    await w.payments.start(); // a second start says nothing new
    const said = w.log.lines.filter((l) => /^stripe:/.test(l));
    assert.deepEqual(said, ['stripe: payments are not set up on production yet (the stage publishes without them); put the keys in the stage\'s Secrets and publish again']);

    const notSetUp = { ok: false, code: 'payments_not_set_up', error: 'Payments are not set up on production yet.' };
    for (const [m, p, b] of [['GET', '/api/stripe/row/r1'], ['POST', '/api/stripe/checkout', { row: 'r1' }], ['POST', '/api/stripe/confirm', { sessionId: 'cs_x' }],
      ['POST', '/api/stripe/pay-saved', { row: 'r1' }], ['GET', '/api/stripe/catalog'], ['GET', '/api/stripe/owner'], ['POST', '/api/stripe/refund', {}],
      ['POST', '/api/stripe/notify', { id: 'evt_1' }], ['GET', '/api/stripe/notify'], ['GET', '/api/stripe/nope'], ['GET', '/api/stripe']]) {
      const res = await w.call(m, p, b);
      assert.equal(res.status, 503, `${m} ${p}`);
      assert.deepEqual(res.body, notSetUp, `${m} ${p}`);
    }
    // What the page needs to draw itself: the status (payments off, in words) and the elements' files.
    const s = await w.call('GET', '/api/stripe/status');
    assert.equal(s.status, 200);
    assert.equal(s.body.configured, false);
    assert.equal(s.body.waiting, true);
    assert.equal(s.body.publishableKey, null);
    assert.equal(s.body.says, 'Payments are not set up on production yet.');
    assert.equal((await w.call('GET', '/api/stripe/ui/stripe-ui.js')).status, 200);
    assert.equal((await w.call('GET', '/api/stripe/setup')).status, 200);
    // The project's own routes are untouched.
    assert.deepEqual((await w.call('GET', '/api/hello')).body, { ok: true });
    assert.deepEqual(w.pool.asked, [], 'a waiting seed asks nothing of the database');
  } finally { w.close(); }
});

test('waiting with a live key (bogus or not): Stripe is never called, start resolves, nothing is registered', async () => {
  const stripe = await stubStripe({ key: 'sk_live_bogus123', livemode: true });
  const w = await serve({ stripe, env: { STAGE: 'production', PW_SEEDS_WAITING: 'effortless-stripe', STRIPE_SECRET_KEY: 'sk_live_bogus123', STRIPE_PUBLISHABLE_KEY: 'pk_live_bogus123', PW_PUBLIC_URL: 'https://shop.example.test' } });
  try {
    const r = await w.payments.start();
    assert.equal(r.waiting, true);
    await w.call('GET', '/api/hello');
    await w.call('POST', '/api/stripe/notify', { id: 'evt_1' });
    await w.call('POST', '/api/stripe/checkout', { row: 'r1' });
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(stripe.requests().length, 0, 'the stand-in Stripe saw no request');
    assert.deepEqual(w.pool.asked, []);
    // Keys present change nothing: still waiting.
    assert.equal((await w.call('POST', '/api/stripe/checkout', { row: 'r1' })).body.code, 'payments_not_set_up');
  } finally { w.close(); await stripe.close(); }
});

test('not waiting: a published stage that cannot take payments still refuses to start, as before', async () => {
  for (const env of [{ STAGE: 'production' }, { STAGE: 'beta', PW_SEEDS_WAITING: 'other-seed' }, { STAGE: 'production', PW_SEEDS_WAITING: '' }]) {
    const w = await serve({ env });
    try {
      await assert.rejects(w.payments.start(), new RegExp(`stripe: ${env.STAGE} cannot take payments, so the server does not start\\. STRIPE_SECRET_KEY is missing`));
    } finally { w.close(); }
  }
});
