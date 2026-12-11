// Test helpers: a throwaway database per test, and a config folder from overrides.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadConfig } from '../server/config.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A Postgres 15+ it may create databases and roles in. The password, if any, comes from pgpass.
export const ADMIN_URL = process.env.STRIPE_TEST_PG || 'postgres://postgres@localhost:5432/postgres';

export async function pgAvailable() {
  const c = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 1500 });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}

let n = 0;
/** Creates a database, returns { pool, url, drop }. */
export async function freshDb(name) {
  const dbName = `sttest_${name}_${process.pid}_${++n}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`);
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  return {
    pool, url, name: dbName,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

/**
 * A seed folder for one test: the seed's own manifest is read from the seed; the answers come from here.
 * `signIn`: a magic-links config beside it (server/magic-links), as in a project with both seeds.
 */
export function configDir(overrides = {}, { signIn = null, projectName = 'shop' } = {}) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'stcfg-'));
  const dir = path.join(project, 'server', 'stripe');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(project, 'effortless.json'), JSON.stringify({ Name: projectName, ProjectTranspilers: [] }));
  fs.writeFileSync(path.join(dir, 'stripe.config.json'), JSON.stringify(overrides));
  if (signIn) {
    const ml = path.join(project, 'server', 'magic-links');
    fs.mkdirSync(ml, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'magic-links-seed.json'), path.join(ml, 'effortless-seed.json'));
    fs.writeFileSync(path.join(ml, 'magic-links.config.json'), JSON.stringify(signIn));
  }
  return dir;
}

export const config = (overrides = {}, opts = {}) => loadConfig(configDir(overrides, opts), {});
export const silent = { log() {}, error() {}, warn() {} };
