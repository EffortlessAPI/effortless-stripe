// The real transpiler's output (test/fixtures/transpiled, rulebook-to-postgres on a rulebook the install script
// wrote), run the two ways a project runs it, with the seed paying, subscribing and refunding against each.
//   Dev:   a superuser runs the files in order, foreign keys enforced (99-fk-constraints.sql), as reset-rulebook-db.sh does.
//   Stage: a NOCREATEROLE owner runs update-effortless-schema.sql (the release, twice: it must be idempotent), and
//          the server connects as an app role with row access only, the way bases runs a published stage.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { pgAvailable, freshDb, ROOT } from './helpers.mjs';
import { stubStripe } from './stub-stripe.mjs';
import { projectServer, rows } from './project.mjs';
import { plan } from '../scripts/install.mjs';
import { loadConfig } from '../server/config.js';
import { configDir } from './helpers.mjs';

const FIX = path.join(ROOT, 'test', 'fixtures', 'transpiled');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const CONFIG = { ...JSON.parse(read('stripe.config.json')), projectName: 'retreat', ownerRole: 'admin' };
const PEOPLE = { p1: ['admin'] };
const skip = !(await pgAvailable());
const T = (name, fn) => test(name, { skip: skip && 'no Postgres at STRIPE_TEST_PG' }, fn);

test('the fixture is current: the install has nothing to add to the rulebook it was made from', () => {
  const rb = JSON.parse(read('effortless-rulebook.json'));
  const cfg = loadConfig(configDir(CONFIG, { projectName: 'retreat' }), {});
  const p = plan(rb, cfg);
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.changes, [], 'the seed changed its tables or SQL: make the fixture again (test/fixtures/transpiled/README.md)');
});

/** Buy a registration, a subscription and a day pass, and refund one, through the seed. */
async function payEverything(srv, stripe, db) {
  const r = await srv.call('POST', '/api/stripe/checkout', { row: 'r1' }, { as: 'p1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  stripe.act.pay(r.body.sessionId, { save: true });
  const done = await srv.call('POST', '/api/stripe/confirm', { sessionId: r.body.sessionId });
  assert.equal(done.body.paid, true);
  assert.equal(Number((await rows(db, "SELECT amount_to_pay FROM vw_registrations WHERE registration_id = 'r1'"))[0].amount_to_pay), 0, 'the rulebook\'s own calculation sees the payment');

  const sub = await srv.call('POST', '/api/stripe/checkout', { price: 'gold-monthly' }, { as: 'p1' });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  stripe.act.pay(sub.body.sessionId);
  const polled = await srv.ctx.feed.poll();
  assert.equal(polled.failed, 0, JSON.stringify({ polled, events: await rows(db, 'SELECT * FROM stripe.events ORDER BY handled_at') }));
  const s = (await rows(db, 'SELECT * FROM vw_subscriptions'))[0];
  assert.equal(s.is_active, true);
  assert.equal(s.participant, 'p1');

  const day = await srv.call('POST', '/api/stripe/checkout', { price: 'day', quantity: 2 }, { as: 'p1' });
  stripe.act.pay(day.body.sessionId);
  const dayPaid = await srv.call('POST', '/api/stripe/confirm', { sessionId: day.body.sessionId });
  const ref = await srv.call('POST', '/api/stripe/refund', { paymentId: dayPaid.body.paymentId, amount: 10, attempt: 'attempt-tp01' }, { as: 'p1' });
  assert.equal(ref.status, 200, JSON.stringify(ref.body));
  const p = (await rows(db, 'SELECT amount, amount_refunded, refundable_amount FROM vw_payments WHERE payment_id = $1', [dayPaid.body.paymentId]))[0];
  assert.deepEqual([Number(p.amount), Number(p.amount_refunded), Number(p.refundable_amount)], [30, 10, 20]);
  assert.equal((await rows(db, 'SELECT * FROM vw_payments')).length, 3);
}

T('Dev: the files in order as a superuser, foreign keys on; the seed starts, syncs, and records everything', async () => {
  const db = await freshDb('tpdev');
  const stripe = await stubStripe();
  try {
    for (const f of fs.readdirSync(FIX).filter((x) => /^\d\d[b]?-.*\.sql$/.test(x)).sort()) await db.pool.query(read(f));
    const srv = await projectServer({ db, stripe, config: CONFIG, people: PEOPLE });
    try {
      assert.equal(srv.started.ok, true, JSON.stringify(srv.started.problems));
      assert.ok(stripe.store.products.has('ef_retreat_dev_gold'));
      await payEverything(srv, stripe, db);
    } finally { await srv.close(); }
  } finally { await stripe.close(); await db.drop(); }
});

T('a published stage: the release as a NOCREATEROLE owner (twice), the server as an app role; it starts and records everything', async () => {
  const db = await freshDb('tpstage');
  const stripe = await stubStripe();
  const owner = `${db.name}_owner`; const app = `${db.name}_app`; const pw = crypto.randomBytes(8).toString('hex');
  const url = (role) => db.url.replace('://postgres@', `://${role}:${pw}@`);
  try {
    for (const r of [owner, app]) await db.pool.query(`CREATE ROLE ${r} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pw}'`);
    await db.pool.query(`GRANT CONNECT, TEMP, CREATE ON DATABASE ${db.name} TO ${owner}; GRANT CONNECT ON DATABASE ${db.name} TO ${app}; ALTER SCHEMA public OWNER TO ${owner};`);
    const ownerPool = new pg.Pool({ connectionString: url(owner), max: 2 });
    try {
      await ownerPool.query(read('update-effortless-schema.sql'));
      await ownerPool.query(read('update-effortless-schema.sql'));
      await ownerPool.query(read('05-insert-data.sql').replace(/^\s*TRUNCATE.*$/gm, ''));
      await ownerPool.query(`GRANT USAGE ON SCHEMA public TO ${app}; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${app}; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${app};`);
    } finally { await ownerPool.end(); }
    const srv = await projectServer({ db, dbUrl: url(app), stripe, config: CONFIG, people: PEOPLE, env: { STAGE: 'beta' }, start: false });
    try {
      const started = await srv.payments.start();
      assert.equal(started.ok, true, JSON.stringify(started.problems));
      await payEverything(srv, stripe, db);
      const appClient = new pg.Client({ connectionString: url(app) });
      await appClient.connect();
      try { await assert.rejects(appClient.query('SELECT * FROM stripe.events'), /permission denied/); } finally { await appClient.end(); }
      assert.ok((await rows(db, 'SELECT count(*)::int AS n FROM stripe.events'))[0].n > 0, 'the ledger is kept, through the functions');
    } finally { await srv.close(); }
  } finally {
    await stripe.close(); await db.drop();
    const a = new pg.Client({ connectionString: db.url.replace(/\/[^/]*$/, '/postgres') });
    await a.connect(); for (const r of [owner, app]) await a.query(`DROP ROLE IF EXISTS ${r}`).catch(() => {}); await a.end();
  }
});
