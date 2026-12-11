// Stripe's REST API, the few calls the seed makes, without Stripe's SDK (the seed has no runtime dependency).
//
// Every call carries the pinned Stripe-Version (stripe.config.json stripeVersion), so a change of the account's
// default version cannot change a shape the seed reads. A POST that moves money or makes an object carries an
// idempotency key: Stripe answers a repeat with the first answer and does it once.
//
// A failure is an Error with .status (HTTP), .stripe (Stripe's error object: type, code, message, param) and
// .permission (true for a restricted key without the permission: 403).
export const STRIPE_API = 'https://api.stripe.com/v1';

/** { a: { b: [1, 2] } } -> a[b][0]=1&a[b][1]=2, the way Stripe reads a form. Undefined and null are left out. */
export function encodeForm(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const name = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (item && typeof item === 'object' ? encodeForm(item, `${name}[${i}]`, out) : out.append(`${name}[${i}]`, String(item))));
    else if (typeof v === 'object') encodeForm(v, name, out);
    else out.append(name, String(v));
  }
  return out;
}

export function stripeClient({ key, version, base = STRIPE_API, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  if (!key) throw new Error('stripe: no secret key');
  const call = async (method, path, { form, query, idempotencyKey } = {}) => {
    const qs = query ? `${path.includes('?') ? '&' : '?'}${encodeForm(query)}` : '';
    let r;
    try {
      r = await fetchImpl(`${base}${path}${qs}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          ...(version ? { 'stripe-version': version } : {}),
          ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: form ? encodeForm(form).toString() : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw Object.assign(new Error(`Stripe did not answer (${e.message})`), { status: 0, stripe: {}, unreachable: true });
    }
    let body = null;
    try { body = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) {
      const err = body?.error || {};
      throw Object.assign(new Error(err.message || `Stripe answered ${r.status}`), {
        status: r.status, stripe: err, permission: r.status === 403, missing: r.status === 404 || err.code === 'resource_missing',
      });
    }
    return body;
  };
  return {
    key,
    live: /^(sk|rk)_live_/.test(key),
    get: (path, query) => call('GET', path, { query }),
    post: (path, form = {}, idempotencyKey) => call('POST', path, { form, idempotencyKey }),
    del: (path) => call('DELETE', path),
    /** Every object of a list, following has_more (at most `max`). */
    async all(path, query = {}, max = 10000) {
      const out = []; let after = null;
      for (;;) {
        const page = await call('GET', path, { query: { limit: 100, ...query, ...(after ? { starting_after: after } : {}) } });
        const data = page?.data ?? [];
        out.push(...data);
        if (!page?.has_more || !data.length || out.length >= max) return out;
        after = data[data.length - 1].id;
      }
    },
  };
}
