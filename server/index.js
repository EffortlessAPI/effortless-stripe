// effortless-stripe, the project's server half.
//
//   import { stripePayments } from '../stripe/server/index.js';
//   const payments = stripePayments({ pool, signIn });   // signIn: the sign-in seed's magicLinks(...), when installed
//   app.use(signIn.middleware);                            // the sign-in seed first, when installed
//   app.use(payments.middleware);                          // then this, before the project's routes and the generated API
//   await payments.start();                                // before app.listen: checks the keys, syncs the catalog,
//                                                          // starts the pull feed. A published stage that cannot take
//                                                          // payments refuses to start here; Dev starts and says why.
//
// It answers /api/stripe/* (routes.js). Every other request passes through untouched; on a published stage the
// first one tells the server its own address, for the doorbell it registers with Stripe (endpoint.js).
//
// Who is who: with the sign-in seed, the session (its cookie or a Bearer token) is read here through
// signIn.readSession, so /api/stripe can sit in the sign-in seed's publicPaths and still know the buyer; rows are
// read as that person (signIn.asCaller: row-level security decides), and the seed's writes are system writes
// (signIn.asSystem). Without it, everyone is a guest, and the owner page opens in Dev only (or through
// options.isOwner(req), the project's own protection).
//
// Waiting: a published stage the owner publishes before they have the keys carries this seed's id in
// PW_SEEDS_WAITING (the manifest's platform.canWait). Then the seed is off and nothing else: start() never throws and
// never calls Stripe or the database (no feed, no doorbell, no catalog sync); GET /status says so (configured false,
// waiting true) so the elements show "Payments are not set up yet"; every other /api/stripe route answers 503
// payments_not_set_up. The keys do not matter while waiting: the platform takes the mark away when they are typed.
import fs from 'node:fs';
import path from 'node:path';
import { SEED_DIR, loadConfig, stageOf, isWaiting } from './config.js';
import { readKeys } from './keys.js';
import { physical } from './names.js';
import { stripeClient } from './stripe-api.js';
import { stripeFeed } from './feed.js';
import { stripeEndpoint, NOTIFY_PATH } from './endpoint.js';
import { routes, readBody } from './routes.js';
import { stripeCatalog } from './catalog.js';
import { stripeSubscriptions } from './subscriptions.js';

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* not ours */ } }
  }
  return out;
}

export function stripePayments({ pool, signIn = null, dir = SEED_DIR, env = process.env, fetchImpl = globalThis.fetch, apiBase, log = console, isOwner = null, feedEveryMs, recheckMs = 5000 } = {}) {
  if (!pool && !signIn) throw new Error('stripePayments needs { pool } (a pg Pool on DATABASE_URL), and { signIn } when the sign-in seed is installed');
  const cfg = loadConfig(dir, env);
  const stage = stageOf(env);
  const waiting = isWaiting(env);
  const keys = readKeys(cfg, env);
  const ctx = {
    cfg, env, stage, keys, log, waiting, live: keys.want === 'live', n: physical(cfg), problems: [...keys.problems],
    client: keys.secret ? stripeClient({ key: keys.secret, version: cfg.stripeVersion, base: apiBase, fetchImpl }) : null,
    currency: cfg.currency || null, account: null, payKey: null, hasSubscriptionLink: false, signedIn: !!signIn,
    db: {
      system: (sql, params) => (signIn ? signIn.asSystem(sql, params) : pool.query(sql, params)),
      caller: (token, sql, params) => (signIn && token ? signIn.asCaller(token, sql, params) : pool.query(sql, params)),
    },
  };
  ctx.catalog = ctx.n.prices ? stripeCatalog() : null;
  ctx.feed = stripeFeed(ctx, feedEveryMs ? { every: feedEveryMs } : {});
  ctx.endpoint = stripeEndpoint(ctx, { fetchImpl });
  const { handlers } = routes(ctx);

  /** The person signed in (the sign-in seed's session), or null. */
  const who = async (req) => {
    if (req.signIn?.claims && req.signIn.token) return { claims: req.signIn.claims, token: req.signIn.token };
    if (!signIn) return null;
    const auth = String(req.headers.authorization || '');
    const token = /^Bearer /i.test(auth) ? auth.slice(7).trim() : parseCookies(req.headers.cookie)[signIn.config?.cookieName || 'ml_session'];
    if (!token) return null;
    const claims = await signIn.readSession(token).catch(() => null);
    return claims ? { claims, token } : null;
  };
  const ownerOf = async (req, w) => {
    if (isOwner) return !!(await isOwner(req, w?.claims || null));
    if (signIn) return !!w && (w.claims.roles || []).some((r) => String(r).toLowerCase() === String(cfg.ownerRole || '').toLowerCase()) && !!cfg.ownerRole;
    return stage === 'dev';
  };

  // ---------------------------------------------------------------- start
  const problem = (says) => { ctx.problems.push(says); };
  let feedRunning = false; let said = ''; let saidWaiting = false;
  const notSetUp = `Payments are not set up on ${stage} yet.`;
  const start = async () => {
    if (waiting) {
      if (!saidWaiting) log.log?.(`stripe: payments are not set up on ${stage} yet (the stage publishes without them); put the keys in the stage's Secrets and publish again`);
      saidWaiting = true;
      return { ok: false, waiting: true, problems: [] };
    }
    const published = stage !== 'dev';
    ctx.problems = [...keys.problems]; // each start judges afresh (Dev checks again: settle, below)
    if (ctx.client) {
      try {
        ctx.account = await ctx.client.get('/account');
        ctx.currency = cfg.currency || String(ctx.account.default_currency || 'usd').toLowerCase();
        if (ctx.live && ctx.account.charges_enabled === false) problem(`The Stripe account of ${stage}'s live key cannot take payments yet (charges_enabled is false): finish activating it in Stripe's dashboard (Settings > Business details).`);
      } catch (e) {
        problem(e.status === 401 ? `Stripe refused STRIPE_SECRET_KEY on ${stage} (${e.message}). Put the right key in the stage's Secrets.` : `Stripe did not answer on start: ${e.message}`);
      }
    }
    // The database: the seed's SQL built in, the tables there.
    try {
      const db = (await ctx.db.system(`SELECT to_regprocedure('stripe.begin(text)') IS NOT NULL AS fn, to_regclass($1) IS NOT NULL AS payments, to_regclass($2) IS NOT NULL AS refunds,
          ${ctx.n.payTable ? `(SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = to_regclass($3) AND i.indisprimary LIMIT 1)` : 'NULL'} AS pay_key,
          EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $4 AND column_name = $5) AS sub_link,
          to_regclass($6) IS NOT NULL AS subs, to_regclass($7) IS NOT NULL AS catalog`,
      [`public.${ctx.n.payments}`, `public.${ctx.n.refunds}`, ctx.n.payTable ? `public.${ctx.n.payTable}` : null, ctx.n.payments, ctx.n.subscriptionLink,
        `public.${ctx.n.subscriptions}`, ctx.n.prices ? `public.${ctx.n.pricesView}` : null])).rows[0];
      if (ctx.n.prices && !db.catalog) problem(`The catalog tables (${cfg.productsTable}, ${cfg.pricesTable}) are not in the database: run install.mjs --write, then rebuild.`);
      // Subscriptions are recorded where there is a table for them (the install adds it with a recurring price).
      ctx.subscriptions = db.subs ? stripeSubscriptions() : null;
      if (!db.fn) problem('The database has no stripe schema yet: the seed\'s ERBCustomizations row is not built in. Run node server/stripe/scripts/install.mjs --write, then rebuild.');
      if (!db.payments || !db.refunds) problem(`The database has no ${cfg.paymentsTable} or ${cfg.refundsTable} table yet: run install.mjs --write, then rebuild.`);
      if (ctx.n.payTable && !db.pay_key) problem(`The table paid for, ${cfg.payTable}, is not in the database.`);
      ctx.payKey = db.pay_key; ctx.hasSubscriptionLink = db.sub_link;
    } catch (e) { problem(`The database did not answer: ${e.message}`); }

    if (ctx.catalog && ctx.client && !ctx.problems.length) {
      try { await ctx.catalog.sync(ctx); } catch (e) { problem(`The catalog could not be synced to Stripe: ${e.message}`); }
    }
    if (ctx.problems.length && published) {
      throw new Error(`stripe: ${stage} cannot take payments, so the server does not start. ${ctx.problems.join(' ')}`);
    }
    const now = ctx.problems.join('\n');
    if (now !== said) for (const p of ctx.problems) log.error?.(`stripe: not ready: ${p}`);
    if (ctx.client && !feedRunning && !ctx.problems.some((p) => /database/.test(p))) { feedRunning = true; ctx.feed.start(); }
    void ctx.endpoint.atStart();
    if (!ctx.problems.length && now !== said) log.log?.(`stripe: ${stage} ready (${ctx.live ? 'live' : 'test'} payments)`);
    said = now;
    return { ok: !ctx.problems.length, problems: ctx.problems };
  };

  // Dev checks again. Its server starts before or beside a rebuild of its database (the seed's schema arrives with
  // the rebuild that builds the ERBCustomizations row in), and a check made once at start kept saying "no stripe
  // schema yet" until someone restarted the server (2026-12-11). While Dev is not ready for a reason other than its
  // keys (those come from the environment, which a restart alone changes), a request to /api/stripe checks again,
  // at most every recheckMs. A published stage that cannot take payments never started, so it has nothing to settle.
  let checking = null; let checkedAt = 0;
  const settle = () => {
    if (stage !== 'dev' || !ctx.problems.length || keys.problems.length) return null;
    if (checking) return checking;
    if (Date.now() - checkedAt < recheckMs) return null;
    checking = start().catch((e) => log.error?.(`stripe: checking again: ${e.message}`)).finally(() => { checkedAt = Date.now(); checking = null; });
    return checking;
  };

  // ---------------------------------------------------------------- requests
  const uiDir = path.join(SEED_DIR, 'ui');
  const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8' };
  const sendFile = (res, file) => {
    const full = path.join(uiDir, path.basename(file));
    if (!TYPES[path.extname(full)] || !fs.existsSync(full)) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', TYPES[path.extname(full)]);
    res.setHeader('Cache-Control', 'no-cache');
    return res.end(fs.readFileSync(full));
  };
  const json = (res, status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  };

  const middleware = async (req, res, next) => {
    let p;
    try { p = new URL(req.originalUrl || req.url, 'http://local').pathname; } catch { return next(); }
    if (p !== '/api/stripe' && !p.startsWith('/api/stripe/')) {
      if (p.startsWith('/api/') && !waiting) void ctx.endpoint.fromRequest(req);
      return next();
    }
    if (waiting) {
      const sub = p.slice('/api/stripe'.length) || '/';
      if (req.method === 'GET' && sub === '/setup') return sendFile(res, 'setup.html');
      if (req.method === 'GET' && sub.startsWith('/ui/')) return sendFile(res, sub.slice(4));
      // What the app's page reads to draw its buttons: payments are off, in words. Nothing is asked of anyone.
      if (req.method === 'GET' && sub === '/status') {
        return json(res, 200, {
          configured: false, waiting: true, says: notSetUp, mode: keys.want, stage, currency: null, publishableKey: null,
          signedIn: false, guestCheckout: cfg.guestCheckout, savedCards: false, card: null, owner: false,
          sells: { rows: cfg.payTable || null, catalog: !!ctx.n.prices, subscriptions: false }, stripeJs: null,
        });
      }
      return json(res, 503, { ok: false, code: 'payments_not_set_up', error: notSetUp });
    }
    try {
      const sub = p.slice('/api/stripe'.length) || '/';
      if (req.method === 'GET' && sub === '/setup') return sendFile(res, 'setup.html');
      if (req.method === 'GET' && sub.startsWith('/ui/')) return sendFile(res, sub.slice(4));
      if (sub !== '/notify') void ctx.endpoint.fromRequest(req);
      await settle();
      const w = sub === '/notify' ? null : await who(req);
      req.stripe = { who: w, owner: sub === '/notify' ? false : await ownerOf(req, w) };
      req.query ??= Object.fromEntries(new URL(req.originalUrl || req.url, 'http://local').searchParams);
      const [, first, ...rest] = sub.split('/');
      const handler = handlers[`${req.method} /${first}`];
      if (!handler) return json(res, 404, { error: 'not_found' });
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const out = await handler(req, body, rest.join('/'));
      if (out?.redirect) { res.statusCode = 302; res.setHeader('Location', out.redirect); return res.end(); }
      return json(res, 200, out);
    } catch (e) {
      if (!e.status || e.status >= 500) log.error?.(`stripe: ${req.method} ${p}: ${e.stack || e.message}`);
      if (res.headersSent) return undefined;
      if (e.status && e.code) return json(res, e.status, { error: e.code, message: e.words || e.message });
      return json(res, 500, { error: 'stripe_failed', message: e.message });
    }
  };

  return { middleware, start, stop: () => ctx.feed.stop(), ctx, config: cfg, notifyPath: NOTIFY_PATH };
}
