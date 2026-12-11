// The server registers its own doorbell with Stripe (a webhook endpoint to /api/stripe/notify), so nobody sets
// one up in Stripe's dashboard, and no webhook secret is needed: the doorbell reads every event back from Stripe.
//
// Only on a published stage, never Dev (no public address: the pull feed is enough there). The stage's address
// is PW_PUBLIC_URL when the platform gives it; otherwise the Host header of the first real request through the
// project's server (never Origin, which a browser sends and any caller can choose), as https. Before an address
// is given to Stripe the server calls it itself (GET /api/stripe/notify) and gives it only when the answer is this
// stage's mark, made from the secret key, the project and the stage: every copy of this stage's server answers
// alike and no other server can. A wrong address (a name the proxy uses inside, someone's forged Host) is then
// never given to Stripe; a log line says so and it is tried again later.
//
// Ours is found by its metadata (managed_by=effortless, effortless_project, effortless_stage), made when missing
// and moved when the address changed. An endpoint without our metadata is never touched.
import crypto from 'node:crypto';
import { EVENT_TYPES } from './events.js';

export const NOTIFY_PATH = '/api/stripe/notify';
const RETRY_MS = 15 * 60 * 1000;

/** This stage's mark, or null without a key. It shows nothing of the key. */
export const probeMark = (ctx) => (ctx.keys?.secret ? crypto.createHmac('sha256', ctx.keys.secret).update(`notify-probe:${ctx.cfg.projectName}:${ctx.stage}`).digest('hex').slice(0, 32) : null);

/** The https address of a Host header, or null for localhost, private addresses, a bare name and anything that is not a host. */
export const addressOf = (host) => {
  const h = String(host ?? '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(h)) return null;
  const name = h.replace(/:\d+$/, '');
  if (!name.includes('.') || name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name.endsWith('.internal')
    || /^(127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(name) || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return null;
  return `https://${h}`;
};

export function stripeEndpoint(ctx, { fetchImpl = globalThis.fetch } = {}) {
  const tried = new Map(); // address -> { at, failed, promise }
  let current = null; // { id, url } once registered
  const published = () => ctx.stage !== 'dev';
  const fixed = () => (ctx.env.PW_PUBLIC_URL ? String(ctx.env.PW_PUBLIC_URL).trim().replace(/\/+$/, '') : null);

  const metadata = () => ({ managed_by: 'effortless', effortless_project: ctx.cfg.projectName, effortless_stage: ctx.stage });
  const isOurs = (e) => e?.metadata?.managed_by === 'effortless' && e.metadata.effortless_project === ctx.cfg.projectName && e.metadata.effortless_stage === ctx.stage;

  const reachesUs = async (address) => {
    try {
      const r = await fetchImpl(`${address}${NOTIFY_PATH}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      const body = await r.json();
      return r.ok && body?.probe === probeMark(ctx);
    } catch { return false; }
  };

  const register = async (address) => {
    const url = `${address}${NOTIFY_PATH}`;
    if (!(await reachesUs(address))) throw new Error(`${address} did not answer as this server, so it was not given to Stripe`);
    const found = (await ctx.client.all('/webhook_endpoints', {}, 2000)).find(isOurs) || null;
    let endpoint = found;
    if (!found) {
      endpoint = await ctx.client.post('/webhook_endpoints', {
        url, enabled_events: EVENT_TYPES, metadata: metadata(), api_version: ctx.cfg.stripeVersion,
        description: `Effortless: ${ctx.cfg.projectName} (${ctx.stage}). Made by the app itself; it moves this when its address changes.`,
      });
    } else if (found.url !== url || EVENT_TYPES.some((t) => !found.enabled_events?.includes(t))) {
      endpoint = await ctx.client.post(`/webhook_endpoints/${encodeURIComponent(found.id)}`, { url, enabled_events: EVENT_TYPES });
    }
    current = { id: endpoint.id, url: endpoint.url || url };
    ctx.log.log?.(`stripe: webhook endpoint ${endpoint.id} ${found ? (found.url !== url ? 'moved to' : 'is') : 'made for'} ${current.url} (${ctx.live ? 'live' : 'test'} account)`);
    return current;
  };

  const ensure = (address) => {
    if (!published() || !address || !ctx.client) return null;
    const was = tried.get(address);
    if (was && (!was.failed || Date.now() - was.at < RETRY_MS)) return was.promise;
    const entry = { at: Date.now(), failed: false, promise: null };
    entry.promise = register(address).catch((e) => { entry.failed = true; entry.at = Date.now(); ctx.log.error?.(`stripe: webhook endpoint for ${address} not registered: ${e.message}`); return null; });
    tried.set(address, entry);
    return entry.promise;
  };

  return {
    ensure,
    current: () => current,
    /** On start: only PW_PUBLIC_URL is known before a request. */
    atStart: () => (published() && fixed() ? ensure(fixed()) : null),
    /**
     * A real request through the project's server: its Host, unless PW_PUBLIC_URL said already. Once an address
     * answered as this server, no other is tried; until then at most 5 different ones per process, so a forged
     * Host cannot make the server call out to many places.
     */
    fromRequest(req) {
      if (!published()) return null;
      if (fixed()) return ensure(fixed());
      if (current) return null;
      const address = addressOf(req.headers?.host);
      if (!address) return null;
      if (!tried.has(address) && tried.size >= 5) return null;
      return ensure(address);
    },
  };
}
