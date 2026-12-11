#!/usr/bin/env node
// Is the seed wired into this project, and can this stage take payments? Prints what is done and what is missing,
// each with the fix.
//
//   node server/stripe/scripts/doctor.mjs [--rulebook <path>] [--json]
//
// Offline: the config, the rulebook (install.mjs's mapping), the project's server. Online, when this shell has the
// stage's STRIPE_SECRET_KEY (Dev's runner does; never paste a key into a chat or a file): the Stripe account check
// (account.js), the same one the owner page shows. Exit code 0 when every check passes, 1 otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEED_DIR, MANIFEST, loadConfig, signInSettings, stageOf } from '../server/config.js';
import { readKeys } from '../server/keys.js';
import { physical } from '../server/names.js';
import { stripeClient } from '../server/stripe-api.js';
import { accountCheck } from '../server/account.js';
import { args, rulebookPath, findProjectRoot } from './lib.mjs';

const check = (id, ok, says, fix) => ({ id, ok: !!ok, says, ...(ok ? {} : { fix }) });

export async function doctor({ rulebook: explicit, seedDir = SEED_DIR, cwd = process.cwd(), env = process.env, apiBase, fetchImpl, rulebookChecks } = {}) {
  const checks = [];
  let cfg = null;
  try { cfg = loadConfig(seedDir, env); checks.push(check('config', true, 'stripe.config.json reads, every setting known')); }
  catch (e) { checks.push(check('config', false, e.message, 'Fix stripe.config.json: every key must be a setting declared in effortless-seed.json.')); }

  const file = rulebookPath(explicit, seedDir) || rulebookPath(explicit, cwd);
  const root = file ? (findProjectRoot(path.dirname(file)) || path.dirname(path.dirname(file))) : null;
  let rb = null;
  if (!file || !fs.existsSync(file)) checks.push(check('rulebook', false, 'No rulebook found', 'Run inside the project, or pass --rulebook.'));
  else rb = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (cfg && rb && rulebookChecks) checks.push(...rulebookChecks(rb, cfg));

  // The project's server: the sign-in seed first (when installed), then this seed, then start() before listen.
  const serverDir = path.resolve(seedDir, '..');
  const serverSrc = ['src/server.js', 'src/server.ts', 'server.js', 'index.js'].map((f) => path.join(serverDir, f)).find((f) => fs.existsSync(f));
  const src = serverSrc ? fs.readFileSync(serverSrc, 'utf8') : '';
  const rel = serverSrc ? path.relative(root || cwd, serverSrc) : null;
  checks.push(check('server', /stripePayments\s*\(/.test(src) && /payments\.middleware|\.middleware\)/.test(src),
    serverSrc ? `${rel} ${/stripePayments\s*\(/.test(src) ? 'calls stripePayments(...)' : 'does not call stripePayments(...) yet'}` : 'No server entry found next to the seed',
    'In server/src/server.js: import { stripePayments } from \'../stripe/server/index.js\'; const payments = stripePayments({ pool, signIn }); app.use(payments.middleware) before the project\'s routes (INTEGRATE.md, step 5).'));
  checks.push(check('start', /\.start\s*\(\s*\)/.test(src), 'The server awaits payments.start() before it listens',
    'Add `await payments.start();` before app.listen(...): it checks the keys, syncs the catalog and starts the pull feed, and on a published stage refuses to start when payments cannot work.'));
  const ml = signInSettings(seedDir);
  if (ml) {
    const open = (ml.publicPaths || '').split(',').map((s) => s.trim());
    const gated = (ml.protect || '').split(',').map((s) => s.trim()).some((p) => p === '/api/stripe' || '/api/stripe/'.startsWith(`${p}/`) || p === '/');
    checks.push(check('public', !gated || open.some((p) => p === '/api/stripe' || p === '/api' || p === '/'), 'The sign-in seed lets /api/stripe through (the seed reads the session itself)',
      'Add /api/stripe to the sign-in seed\'s publicPaths: node server/magic-links/scripts/install.mjs --set publicPaths=<what it has>,/api/stripe --write. Stripe\'s doorbell and guests need it; the seed still refuses what needs a person.'));
    const signAt = src.search(/signIn\.middleware/); const payAt = src.search(/payments\.middleware/);
    checks.push(check('order', signAt < 0 || payAt < 0 || signAt < payAt, 'The sign-in seed runs before this one', 'Put app.use(signIn.middleware) above app.use(payments.middleware).'));
    checks.push(check('signin', /stripePayments\s*\(\s*\{[^}]*signIn/.test(src), 'stripePayments is given the sign-in seed ({ pool, signIn })',
      'Pass the sign-in seed in: stripePayments({ pool, signIn }). Without it everyone is a guest and the owner page opens in Dev only.'));
  }

  // The keys and the account, when this shell has them.
  let account = null;
  if (cfg) {
    const keys = readKeys(cfg, env);
    const stage = stageOf(env);
    if (!keys.present.secret && !keys.present.publishable) {
      checks.push(check('keys', false, `No Stripe keys in this shell (${stage})`, `Put STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY in ${stage === 'dev' ? 'Dev\'s' : `${stage}'s`} Secrets (Settings > Secrets on effortlessapi.com): the owner types them there, never in a chat. Test keys: https://dashboard.stripe.com/test/apikeys. Then run this again, or open the owner page (/api/stripe/setup).`));
    } else {
      checks.push(check('keys', !keys.problems.length, keys.problems.length ? keys.problems.join(' ') : `${stage}: ${keys.want} keys${keys.restricted ? ' (a restricted key)' : ''}`, 'Put the right keys in the stage\'s Secrets.'));
      if (keys.secret) {
        const ctx = { cfg, stage, keys, live: keys.live, n: physical(cfg), catalog: cfg.pricesTable ? {} : null, db: null,
          client: stripeClient({ key: keys.secret, version: cfg.stripeVersion, base: apiBase, fetchImpl }) };
        const recurring = !!(rb && cfg.pricesTable && rb[cfg.pricesTable]?.data?.some((r) => String(r.Interval || '').trim()));
        account = await accountCheck(ctx, { recurring });
        checks.push(check('account', account.ready, account.account ? `Stripe account ${account.account.name || account.account.id} (${account.account.country}, ${String(account.account.currency || '').toUpperCase()})${account.ready ? ': can take payments with these choices' : ''}` : 'Stripe did not answer',
          account.refusals.join(' ')));
      }
    }
  }
  return { ok: checks.every((c) => c.ok), version: MANIFEST.seed.version, checks, account };
}

export function print(out, log = console.log) {
  for (const c of out.checks) log(`${c.ok ? 'ok  ' : 'FIX '} ${c.id}: ${c.says}${c.ok ? '' : `\n       -> ${c.fix}`}`);
  const a = out.account;
  if (a?.account) {
    for (const w of a.warnings) log(`note  ${w}`);
    if (a.tax) log(`tax   Stripe Tax ${a.tax.status || 'unknown'}; registered in: ${a.tax.registrations.join(', ') || 'nowhere yet'}`);
    if (a.paymentMethods) log(`pay   payment methods on: ${a.paymentMethods.join(', ')}`);
    for (const f of a.fees?.lines || []) log(`fee   ${f.says} (${f.source})`);
    if (a.fees) log(`      ${a.fees.note}`);
  }
  log(out.ok ? '\nEverything is wired. The owner page is /api/stripe/setup.' : '\nNot done yet: fix the lines marked FIX, then run this again.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = args();
  const { rulebookChecks } = await import('./install.mjs').catch(() => ({}));
  const out = await doctor({ rulebook: a.value('--rulebook'), rulebookChecks });
  if (a.flag('--json')) console.log(JSON.stringify(out, null, 2)); else print(out);
  process.exitCode = out.ok ? 0 : 1;
}
