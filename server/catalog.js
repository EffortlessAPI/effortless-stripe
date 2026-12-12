// The catalog: products and prices are authored in the rulebook and pushed to Stripe. The rulebook wins: a change
// made in Stripe's dashboard to something the seed made is put back by the next sync (on every server start, and
// as soon as the feed or the doorbell reports the change), and the report says so in words.
//
//   - A product's id at Stripe is made from the rulebook's: ef_<project>_<stage>_<ProductId>. Per stage, because
//     Dev and Beta share Stripe's test account and their rulebooks can differ: one id for both would have each
//     start set the other's catalog back.
//   - A price is sold by its lookup key <project>.<stage>.<PriceId>. Stripe never changes a price's amount,
//     currency or interval: a change in the rulebook makes a new price that takes the lookup key over
//     (transfer_lookup_key), and the old one is archived. Subscriptions keep the price they started on.
//   - Everything made carries metadata managed_by=effortless, effortless_project, effortless_stage, effortless_id
//     and edit_in (the rulebook's address), so anyone in the dashboard sees where to change it. Only objects
//     carrying it are ever changed or archived: the owner's other products are left alone.
//   - At checkout the price is found by its lookup key and made if missing, so a buyer never meets "no such price".
import { stamp, customerOf } from './payments.js';
import { toMinor, fromMinor, format } from './money.js';

const INTERVALS = new Set(['day', 'week', 'month', 'year']);
const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '-');

export const productIdOf = (ctx, id) => `ef_${safe(ctx.cfg.projectName)}_${safe(ctx.stage)}_${safe(id)}`.slice(0, 200);
export const lookupKeyOf = (ctx, id) => `${ctx.cfg.projectName}.${ctx.stage}.${id}`.slice(0, 200);

const ourMeta = (ctx, id) => ({ ...stamp(ctx), managed_by: 'effortless', effortless_id: String(id), ...(ctx.cfg.editUrl ? { edit_in: ctx.cfg.editUrl } : {}) });
const isOurs = (ctx, o) => o?.metadata?.managed_by === 'effortless' && o.metadata.effortless_project === ctx.cfg.projectName && o.metadata.effortless_stage === ctx.stage;

/** The catalog as the rulebook says it now (the database's vw_ views). */
export async function readCatalog(ctx) {
  const { n } = ctx;
  const products = (await ctx.db.system(`SELECT "${n.productKey}"::text AS id, title, description, is_active FROM public."${n.productsView}" ORDER BY 1`)).rows;
  const prices = (await ctx.db.system(`SELECT "${n.priceKey}"::text AS id, "${n.productLink}"::text AS product, title, amount, lower(currency) AS currency,
      nullif(lower(trim(coalesce(interval, ''))), '') AS interval, interval_count, is_active FROM public."${n.pricesView}" ORDER BY 1`)).rows;
  return { products, prices };
}

/** What a rulebook price is, and what is wrong with it (a sentence), so a broken row never reaches Stripe. */
function wantPrice(ctx, p, productName) {
  const currency = (p.currency || ctx.currency || '').toLowerCase();
  const problems = [];
  if (!/^[a-z]{3}$/.test(currency)) problems.push(`has no currency`);
  if (!(Number(p.amount) >= 0) || p.amount === null) problems.push(`has no amount`);
  if (p.interval && !INTERVALS.has(p.interval)) problems.push(`has interval "${p.interval}" (day, week, month, year or blank)`);
  const count = p.interval ? Math.max(1, Number(p.interval_count || 1)) : null;
  return {
    problems: problems.map((x) => `${productName} price ${p.id} ${x}: not offered until fixed in the rulebook.`),
    unit_amount: toMinor(p.amount, currency), currency, recurring: p.interval ? { interval: p.interval, interval_count: count } : null,
    active: p.is_active !== false,
    words: `${format(p.amount, currency)}${p.interval ? ` every ${count > 1 ? `${count} ${p.interval}s` : p.interval}` : ''}`,
  };
}
const samePrice = (stripePrice, want, productId) => stripePrice.unit_amount === want.unit_amount && stripePrice.currency === want.currency
  && stripePrice.product === productId
  && (!!stripePrice.recurring === !!want.recurring)
  && (!want.recurring || (stripePrice.recurring.interval === want.recurring.interval && Number(stripePrice.recurring.interval_count || 1) === want.recurring.interval_count));

/** Prices by lookup key, 10 keys a call (Stripe's limit). */
async function pricesByKey(ctx, keys) {
  const out = new Map();
  for (let i = 0; i < keys.length; i += 10) {
    for (const p of await ctx.client.all('/prices', { lookup_keys: keys.slice(i, i + 10) })) if (p.lookup_key) out.set(p.lookup_key, p);
  }
  return out;
}

export function stripeCatalog() {
  let running = null;

  /** One product and its prices to Stripe. `lines` gets a sentence per change; `last` is what the previous sync saw in the rulebook. */
  async function syncProduct(ctx, prod, prices, lines, last, existing) {
    const id = productIdOf(ctx, prod.id);
    const name = prod.title || prod.id;
    const want = { name, description: prod.description || '', active: prod.is_active !== false };
    let sp = existing.get(id) || null;
    if (!sp) {
      try { sp = await ctx.client.get(`/products/${encodeURIComponent(id)}`); } catch (e) { if (!e.missing) throw e; }
    }
    let made = false;
    if (!sp) {
      try {
        made = true;
        sp = await ctx.client.post('/products', { id, name: want.name, ...(want.description ? { description: want.description } : {}), active: want.active, metadata: ourMeta(ctx, prod.id) });
        lines.push({ kind: 'added', says: `${name}: added to Stripe.` });
      } catch (e) {
        // Another copy of this server made it a moment ago (the id is ours, so making it is once-only): read it.
        if (e.stripe?.code !== 'resource_already_exists') throw e;
        made = false;
        sp = await ctx.client.get(`/products/${encodeURIComponent(id)}`);
      }
    }
    if (!made) {
      const was = last.products?.[prod.id];
      const patch = {};
      for (const k of ['name', 'description', 'active']) {
        const have = k === 'description' ? (sp.description || '') : sp[k];
        if (have === want[k]) continue;
        patch[k] = want[k];
        const label = k === 'name' ? 'title' : k === 'active' ? 'on sale' : 'description';
        const shown = (v) => (k === 'active' ? (v ? 'yes' : 'no') : `"${v}"`);
        const rulebookChanged = was && was[k] !== undefined && was[k] !== want[k];
        lines.push(rulebookChanged
          ? { kind: 'updated', says: `${name}: ${label} changed in the rulebook; Stripe updated to ${shown(want[k])}.` }
          : { kind: 'put_back', says: `${name}: ${label} was changed in Stripe (${shown(have)}); set back to ${shown(want[k])}. Change it in the rulebook instead.` });
      }
      const meta = ourMeta(ctx, prod.id);
      if (Object.entries(meta).some(([k, v]) => sp.metadata?.[k] !== v)) patch.metadata = meta;
      if (Object.keys(patch).length) {
        if ('description' in patch && !patch.description) patch.description = '';
        sp = await ctx.client.post(`/products/${encodeURIComponent(id)}`, patch);
      }
    }

    // Prices.
    const keys = prices.map((p) => lookupKeyOf(ctx, p.id));
    const byKey = keys.length ? await pricesByKey(ctx, keys) : new Map();
    for (const p of prices) {
      const w = wantPrice(ctx, p, name);
      if (w.problems.length) { lines.push(...w.problems.map((says) => ({ kind: 'problem', says }))); continue; }
      const key = lookupKeyOf(ctx, p.id);
      const cur = byKey.get(key);
      const label = `${name}${p.title ? ` (${p.title})` : ''}`;
      if (cur && samePrice(cur, w, id)) {
        const patch = {};
        if (cur.active !== w.active) {
          patch.active = w.active;
          const wasActive = last.prices?.[p.id]?.active;
          lines.push(wasActive !== undefined && wasActive !== w.active
            ? { kind: 'updated', says: `${label}: ${w.active ? 'on sale again' : 'no longer sold'} (the rulebook).` }
            : { kind: 'put_back', says: `${label}: was ${cur.active ? 'put on sale' : 'archived'} in Stripe; set back (${w.active ? 'on sale' : 'not sold'}). Change it in the rulebook instead.` });
        }
        const meta = ourMeta(ctx, p.id);
        if (Object.entries(meta).some(([k, v]) => cur.metadata?.[k] !== v)) patch.metadata = meta;
        if (Object.keys(patch).length) await ctx.client.post(`/prices/${encodeURIComponent(cur.id)}`, patch);
        continue;
      }
      // New, or its amount, currency or interval changed: a new price takes the lookup key over; the old is archived.
      const made = await ctx.client.post('/prices', {
        product: id, unit_amount: w.unit_amount, currency: w.currency, ...(w.recurring ? { recurring: w.recurring } : {}),
        lookup_key: key, transfer_lookup_key: true, active: w.active, nickname: p.title || undefined, metadata: ourMeta(ctx, p.id),
      });
      if (cur) {
        if (cur.active && isOurs(ctx, cur)) await ctx.client.post(`/prices/${encodeURIComponent(cur.id)}`, { active: false });
        const old = `${format(fromMinor(cur.unit_amount, cur.currency), cur.currency)}${cur.recurring ? ` every ${cur.recurring.interval}` : ''}`;
        lines.push({ kind: 'repriced', says: `${label}: ${old} -> ${w.words}. A new price at Stripe; subscriptions on the old one keep it until they end.` });
      } else lines.push({ kind: 'added', says: `${label}: ${w.words}, added to Stripe.` });
      byKey.set(key, made);
    }
    return sp;
  }

  async function run(ctx, { quietWhenSame = false } = {}) {
    const lines = [];
    const { products, prices } = await readCatalog(ctx);
    const last = (await ctx.db.system('SELECT stripe.get($1) AS v', ['catalog'])).rows[0].v || {};
    // Ours at Stripe, one list for all: products made here that the rulebook no longer has are archived.
    const existing = new Map();
    for (const sp of await ctx.client.all('/products', {}, 5000)) if (isOurs(ctx, sp)) existing.set(sp.id, sp);
    for (const prod of products) {
      try {
        await syncProduct(ctx, prod, prices.filter((p) => p.product === prod.id), lines, last, existing);
      } catch (e) {
        lines.push({ kind: 'failed', says: `${prod.title || prod.id}: not synced (${e.permission ? `the key may not change products or prices: ${e.message}` : e.message}).` });
      }
    }
    for (const p of prices.filter((x) => !products.some((pr) => pr.id === x.product))) {
      lines.push({ kind: 'problem', says: `Price ${p.id} belongs to no product in the rulebook: not offered.` });
    }
    const known = new Set(products.map((p) => productIdOf(ctx, p.id)));
    for (const [id, sp] of existing) {
      if (known.has(id) || !sp.active) continue;
      await ctx.client.post(`/products/${encodeURIComponent(id)}`, { active: false });
      lines.push({ kind: 'archived', says: `${sp.name}: no longer in the rulebook; archived at Stripe (subscriptions to it keep running until they end).` });
    }
    const snapshot = {
      products: Object.fromEntries(products.map((p) => [p.id, { name: p.title || p.id, description: p.description || '', active: p.is_active !== false }])),
      prices: Object.fromEntries(prices.map((p) => [p.id, { active: p.is_active !== false }])),
    };
    const failed = lines.filter((l) => l.kind === 'failed');
    const report = { at: new Date().toISOString(), ok: !failed.length, products: products.length, prices: prices.length,
      lines: lines.length ? lines : [{ kind: 'same', says: `Stripe matches the rulebook (${products.length} product${products.length === 1 ? '' : 's'}, ${prices.length} price${prices.length === 1 ? '' : 's'}).` }] };
    if (!failed.length) await ctx.db.system('SELECT stripe.put($1, $2)', ['catalog', JSON.stringify(snapshot)]);
    // A sync the feed set off that found nothing changed keeps the last report (which says what was put back).
    const changed = lines.some((l) => l.kind !== 'problem');
    if (changed || !quietWhenSame) await ctx.db.system('SELECT stripe.put($1, $2)', ['sync_report', JSON.stringify(report)]);
    ctx.lastSync = report;
    for (const l of report.lines) ctx.log.log?.(`stripe catalog: ${l.says}`);
    if (failed.length) throw Object.assign(new Error(failed.map((l) => l.says).join(' ')), { report });
    return report;
  }

  const api = {
    /** Rulebook -> Stripe. Never two at once. */
    sync(ctx, opts) {
      running ??= run(ctx, opts).finally(() => { running = null; });
      return running;
    },
    async onChanged(ctx) {
      // Our own changes come back as events too: a sync then finds nothing to do, and says nothing.
      const r = await api.sync(ctx, { quietWhenSame: true }).catch((e) => e.report || { lines: [] });
      return r.lines?.some((l) => l.kind === 'put_back') ? 'put back' : 'checked';
    },
    lookupKeyOf,

    /** The Checkout form for a catalog price (body.price is the rulebook's price id). */
    /** The catalog price asked for, as the rulebook has it and as Stripe has it (made now if the sync has not). */
    async priceOf(ctx, body) {
      const { n } = ctx;
      const priceId = String(body.price ?? '');
      const quantity = Math.max(1, Math.min(99, Math.floor(Number(body.quantity ?? 1)) || 1));
      const row = /^[A-Za-z0-9_.:@-]{1,200}$/.test(priceId) ? (await ctx.db.system(
        `SELECT pr."${n.priceKey}"::text AS id, pr.title AS price_title, pr.is_active AS price_active, pr.amount, lower(pr.currency) AS currency,
                nullif(lower(trim(coalesce(pr.interval, ''))), '') AS interval, pr.interval_count, p."${n.productKey}"::text AS product, p.title, p.description, p.is_active
           FROM public."${n.pricesView}" pr JOIN public."${n.productsView}" p ON p."${n.productKey}"::text = pr."${n.productLink}"::text
          WHERE pr."${n.priceKey}"::text = $1`, [priceId])).rows[0] : null;
      if (!row || row.price_active === false || row.is_active === false) throw Object.assign(new Error('not_sold'), { status: 404, code: 'not_sold', words: 'This is not for sale.' });
      const w = wantPrice(ctx, { ...row, id: row.id, is_active: true }, row.title || row.product);
      if (w.problems.length) throw Object.assign(new Error('not_sold'), { status: 404, code: 'not_sold', words: 'This is not for sale.' });
      // Found by its lookup key; made now if the sync has not (belt and braces).
      const key = lookupKeyOf(ctx, row.id);
      let price = (await pricesByKey(ctx, [key])).get(key);
      if (!price || !price.active || !samePrice(price, w, productIdOf(ctx, row.product))) {
        await syncProduct(ctx, { id: row.product, title: row.title, description: row.description, is_active: true },
          [{ ...row, id: row.id, is_active: true }], [], {}, new Map());
        price = (await pricesByKey(ctx, [key])).get(key);
      }
      if (!price) throw Object.assign(new Error('not_sold'), { status: 503, code: 'not_sold', words: 'This cannot be bought right now. Please try again shortly.' });
      const description = `${row.title || row.product}${row.price_title ? ` (${row.price_title})` : ''}`.slice(0, 250);
      return { row, price, quantity, description, recurring: !!w.recurring };
    },

    async checkoutForm(ctx, req, buyer, body) {
      const { cfg } = ctx;
      const { row, price, quantity, description, recurring } = await api.priceOf(ctx, body);
      // A one-time purchase offers to keep the card, as paying a row does (a subscription keeps its own).
      const save = !recurring && cfg.savedCards && !!ctx.n.people && !!buyer.person;
      const meta = stamp(ctx, { effortless_price: row.id, effortless_quantity: String(quantity), effortless_buyer: buyer.key || '', effortless_description: description, effortless_save_card: save ? '1' : '0' });
      if (recurring && !buyer.signedIn && !cfg.guestCheckout) throw Object.assign(new Error('sign_in_required'), { status: 401, code: 'sign_in_required', words: 'Please sign in to subscribe.' });
      const customer = buyer.person ? await customerOf(ctx, buyer.person) : null;
      return {
        mode: recurring ? 'subscription' : 'payment',
        line_items: [{ price: price.id, quantity }],
        metadata: meta,
        ...(recurring ? { subscription_data: { metadata: meta, description } } : { payment_intent_data: { metadata: meta, description } }),
        ...(customer ? { customer } : recurring ? (buyer.email ? { customer_email: buyer.email } : {}) : { customer_creation: 'always', ...(buyer.email ? { customer_email: buyer.email } : {}) }),
        ...(save ? { saved_payment_method_options: { payment_method_save: 'enabled' } } : {}),
        ...(!recurring && cfg.documents === 'invoices' ? { invoice_creation: { enabled: true, invoice_data: { metadata: meta, description } } } : {}),
      };
    },
  };
  return api;
}
