// A project for the tests: its tables (the seed's made from server/tables.js the way rulebook-to-postgres names
// them; the transpiler itself is proven in scripts.test.mjs), a stand-in for the sign-in seed, and the project's
// server (express, as the Loops template writes it) with the seed in front.
import http from 'node:http';
import express from 'express';
import pg from 'pg';
import { freshDb, configDir, silent } from './helpers.mjs';
import { stripePayments } from '../server/index.js';
import { loadConfig } from '../server/config.js';
import { snake } from '../server/names.js';
import { recordTables, catalogTables, PEOPLE_FIELDS } from '../server/tables.js';
import { block } from '../server/sql.js';

const PG = { string: 'text', integer: 'integer', number: 'numeric', boolean: 'boolean', datetime: 'timestamptz' };

/** CREATE TABLE + vw_ view for rulebook tables (raw and relationship fields are columns; the view adds the derived ones). */
export function tableSql(tables) {
  const out = [];
  for (const [name, t] of Object.entries(tables)) {
    const cols = t.schema.filter((f) => f.type === 'raw' || f.type === 'relationship');
    const pk = snake(t.schema[0].name);
    out.push(`CREATE TABLE ${snake(name)} (${cols.map((f) => `${snake(f.name)} ${PG[f.datatype]}${snake(f.name) === pk ? ' PRIMARY KEY' : ''}`).join(', ')});`);
  }
  for (const [name, t] of Object.entries(tables)) {
    const exprs = {};
    for (const f of t.schema.filter((x) => x.type !== 'raw' && x.type !== 'relationship')) {
      const c = snake(f.name);
      const sumifs = /^=SUMIFS\((\w+)!\{\{(\w+)\}\}, \w+!\{\{(\w+)\}\}, \w+!\{\{(\w+)\}\}\)$/.exec(f.formula);
      if (sumifs) exprs[c] = `(SELECT sum(x.${snake(sumifs[2])}) FROM ${snake(sumifs[1])} x WHERE x.${snake(sumifs[3])} = t.${snake(sumifs[4])})`;
      else if (c === 'refundable_amount') exprs[c] = `t.amount - coalesce(${exprs.amount_refunded}, 0)`;
      else if (c === 'is_active') exprs[c] = `t.status IN ('active', 'trialing')`;
      else exprs[c] = `t.${snake(/\{\{(\w+)\}\}/.exec(f.formula)[1])}::text`;
    }
    const derived = Object.entries(exprs).map(([c, e]) => `, ${e} AS ${c}`).join('');
    out.push(`CREATE VIEW vw_${snake(name)} AS SELECT t.*${derived} FROM ${snake(name)} t;`);
  }
  return out.join('\n');
}

// The project: participants pay what their registration owes (Threefold's shape, smaller).
export const PROJECT_SQL = `
CREATE TABLE participants (participant_id text PRIMARY KEY, email text, full_name text, ${PEOPLE_FIELDS.map((f) => `${snake(f.name)} text`).join(', ')});
CREATE TABLE registrations (registration_id text PRIMARY KEY, participant text REFERENCES participants(participant_id), title text, fee numeric, discount numeric);
CREATE VIEW vw_participants AS SELECT *, full_name AS name FROM participants;
INSERT INTO participants (participant_id, email, full_name) VALUES ('p-ann', 'ann@example.test', 'Ann Admin'), ('p-bob', 'bob@example.test', 'Bob Buyer'), ('p-cat', 'cat@example.test', 'Cat Other');
INSERT INTO registrations VALUES ('r1', 'p-bob', 'Bob at the retreat', 120, 0), ('r2', 'p-bob', 'Bob, free day', 0, 0), ('r3', 'p-cat', 'Cat at the retreat', 120, 20);
`;
// What is due is derived: the fee less the discount less what was paid. Made after the payments table exists.
export const DUE_VIEW = (payments = 'payments', link = 'registration') => `
CREATE VIEW vw_registrations AS SELECT r.*, r.title AS name,
  greatest(coalesce(r.fee, 0) - coalesce(r.discount, 0) - coalesce((SELECT sum(p.amount) FROM ${payments} p WHERE p.${link} = r.registration_id), 0), 0) AS amount_to_pay
  FROM registrations r;`;

export const ROW_CONFIG = { payTable: 'Registrations', payAmountField: 'AmountToPay', peopleTable: 'Participants', peopleKeyField: 'ParticipantId', peopleEmailField: 'Email', ownerRole: 'office' };

/** A database with the project's tables, the seed's tables and the seed's SQL. */
export async function projectDb(name, overrides = ROW_CONFIG, opts = {}) {
  return buildProject(await freshDb(name), overrides, opts);
}

/** What a rebuild of Dev puts in a database: the project's tables and the seed's SQL. */
export async function buildProject(db, overrides = ROW_CONFIG, { recurring = false } = {}) {
  const cfg = loadConfig(configDir(overrides), {});
  await db.pool.query(PROJECT_SQL);
  const tables = { ...(cfg.productsTable ? catalogTables(cfg) : {}), ...recordTables(cfg, { recurring }) };
  await db.pool.query(tableSql(tables));
  if (cfg.payTable) await db.pool.query(DUE_VIEW(snake(cfg.paymentsTable)));
  await db.pool.query(block('functions'));
  return { ...db, cfg };
}

/**
 * The sign-in seed, as far as this seed uses it: readSession, asCaller (sets app.jwt for the transaction, as
 * auth.sign_in does), asSystem, config.cookieName. Tokens are 'tok-<person>'.
 */
export function fakeSignIn(pool, people = { 'p-ann': ['office'], 'p-bob': [], 'p-cat': [] }) {
  const claimsOf = (token) => {
    const sub = /^tok-(.+)$/.exec(token || '')?.[1];
    return sub && people[sub] ? { sub, email: `${sub.slice(2)}@example.test`, roles: people[sub], exp: Math.floor(Date.now() / 1000) + 3600 } : null;
  };
  const tx = async (setup, sql, params) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      if (setup) await c.query(setup.sql, setup.params);
      const r = await c.query(sql, params);
      await c.query('COMMIT');
      return r;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  };
  return {
    config: { cookieName: 'ml_session' },
    readSession: async (token) => claimsOf(token),
    asCaller: (token, sql, params) => tx({ sql: "SELECT set_config('app.jwt', $1, true)", params: [JSON.stringify(claimsOf(token))] }, sql, params),
    asSystem: (sql, params) => tx(null, sql, params),
  };
}

export const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/**
 * The project's server: express.json() first (as the Loops template has it, so the doorbell must work behind it),
 * the seed, a project route, and a 404 for the rest. Returns { base, call, payments, close }.
 */
export async function projectServer({ db, stripe, config = ROW_CONFIG, env = {}, signIn = true, isOwner, fetchImpl, start = true, jsonFirst = true, people, dbUrl, extra, recheckMs }) {
  const dir = configDir(config);
  const pool = new pg.Pool({ connectionString: dbUrl || db.url, max: 4 });
  const si = signIn ? fakeSignIn(pool, people) : null;
  const payments = stripePayments({ pool, signIn: si, dir, env: { STRIPE_SECRET_KEY: stripe.key, STRIPE_PUBLISHABLE_KEY: 'pk_test_stub', ...env },
    apiBase: stripe.base, log: process.env.STRIPE_TEST_LOG ? console : silent, isOwner, fetchImpl, feedEveryMs: 3600000, recheckMs });
  const app = express();
  if (jsonFirst) app.use(express.json());
  app.use(payments.middleware);
  app.get('/api/hello', (_q, r) => r.json({ ok: true }));
  extra?.(app);
  const server = http.createServer(app); const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  let started = null;
  if (start) started = await payments.start();
  const call = async (method, p, body, { as, headers = {}, redirect = 'manual' } = {}) => {
    const res = await fetch(base + p, { method, redirect, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as ? { cookie: `ml_session=tok-${as}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let parsed = text; try { parsed = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, body: parsed, location: res.headers.get('location') };
  };
  return { base, port, call, payments, ctx: payments.ctx, started, dir, close: async () => { payments.stop(); server.close(); await pool.end(); } };
}

export const rows = async (db, sql, params) => (await db.pool.query(sql, params)).rows;
