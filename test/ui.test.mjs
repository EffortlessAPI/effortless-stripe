// The UI's files are served, and the status the pay button reads carries what it needs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pgAvailable } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { projectDb, projectServer } from './project.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skip = !(await pgAvailable());
const T = (name, fn) => test(name, { skip: skip && 'no Postgres at STRIPE_TEST_PG' }, fn);

test('the custom elements: one file, every element defined once, no key and no framework', () => {
  const js = fs.readFileSync(path.join(ROOT, 'ui', 'stripe-ui.js'), 'utf8');
  for (const el of ['stripe-pay', 'stripe-catalog', 'stripe-return', 'stripe-portal', 'stripe-card', 'stripe-owner']) assert.match(js, new RegExp(`define\\('${el}'`));
  assert.ok(!/\bimport\s/.test(js.replace(/await import\(/g, '')), 'no imports: plain custom elements');
  assert.ok(!/sk_(test|live)_|rk_(test|live)_/.test(js));
  const html = fs.readFileSync(path.join(ROOT, 'ui', 'setup.html'), 'utf8');
  assert.match(html, /\/api\/stripe\/ui\/stripe-ui\.js/);
  assert.match(html, /stripe-owner/);
});

T('served: the owner page and the elements; nothing outside ui/; the status names Stripe.js of the pinned version', async () => {
  const db = await projectDb('ui');
  const stripe = await stubStripe();
  const srv = await projectServer({ db, stripe });
  try {
    const page = await fetch(`${srv.base}/api/stripe/setup`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const js = await fetch(`${srv.base}/api/stripe/ui/stripe-ui.js`);
    assert.match(js.headers.get('content-type'), /text\/javascript/);
    assert.match(await js.text(), /customElements/);
    for (const p of ['/api/stripe/ui/..%2Fserver%2Fkeys.js', '/api/stripe/ui/nope.js', '/api/stripe/ui/..%2Fstripe.config.json']) {
      assert.equal((await fetch(srv.base + p)).status, 404, p);
    }
    const s = (await srv.call('GET', '/api/stripe/status', null, { as: 'p-bob' })).body;
    assert.equal(s.stripeJs, 'https://js.stripe.com/dahlia/stripe.js');
    assert.equal(s.currency, 'usd');
    assert.equal(s.publishableKey, 'pk_test_stub');
    assert.equal(s.signedIn, true);
    // What a row owes, for its pay button: as the caller sees it; a guest is asked to sign in (guestCheckout off).
    assert.deepEqual((await srv.call('GET', '/api/stripe/row/r1', null, { as: 'p-bob' })).body, { id: 'r1', due: 120, currency: 'usd', description: 'Bob at the retreat' });
    assert.equal((await srv.call('GET', '/api/stripe/row/r2', null, { as: 'p-bob' })).body.due, 0);
    assert.equal((await srv.call('GET', '/api/stripe/row/r1')).status, 401);
    assert.equal((await srv.call('GET', '/api/stripe/row/nope', null, { as: 'p-bob' })).status, 404);
  } finally { await srv.close(); await stripe.close(); await db.drop(); }
});
