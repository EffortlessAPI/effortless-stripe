// The Stripe account check: what the agent tells the owner, the setup screen shows, and doctor.mjs prints.
// Read with the stage's own key; nothing is changed at Stripe.
//
//   - the account: country, default currency, whether it can take payments (charges_enabled) and has its details in
//   - Stripe Tax: set up (tax settings status) and where it is registered
//   - which payment methods are on (payment method configurations)
//   - the customer portal configurations
//   - every call the seed makes, probed, so a restricted key's missing permission is named. Reads are made for real
//     (limit=1). A write is probed with something that cannot change anything (an update of an object that does
//     not exist, or a create without its required fields): a 403 means the permission is missing, anything else
//     means the key may make the call.
import { NOTIFY_PATH } from './endpoint.js';
import { feesFor } from './fees.js';

const PROBES = [
  { call: 'GET /v1/account', permission: 'Account: Read (read by default on every key)' },
  { call: 'GET /v1/events?limit=1', permission: 'Events: Read', for: 'the pull feed and the doorbell' },
  { call: 'GET /v1/customers?limit=1', permission: 'Customers: Read' },
  { call: 'POST /v1/customers/cus_effortless_probe', permission: 'Customers: Write', for: 'a buyer\'s Stripe customer' },
  { call: 'POST /v1/payment_methods/pm_effortless_probe/detach', permission: 'PaymentMethods: Write', for: 'removing a saved card' },
  { call: 'POST /v1/checkout/sessions', permission: 'Checkout Sessions: Write', for: 'the payment page' },
  { call: 'GET /v1/checkout/sessions?limit=1', permission: 'Checkout Sessions: Read' },
  { call: 'POST /v1/payment_intents', permission: 'PaymentIntents: Write', for: 'paying with a saved card' },
  { call: 'GET /v1/payment_intents?limit=1', permission: 'PaymentIntents: Read', for: 'receipts' },
  { call: 'POST /v1/refunds', permission: 'Refunds: Write', for: 'refunds from the owner page' },
  { call: 'GET /v1/refunds?limit=1', permission: 'Refunds: Read' },
  { call: 'GET /v1/disputes?limit=1', permission: 'Disputes: Read', for: 'disputes on the owner page', optional: true },
  { call: 'GET /v1/webhook_endpoints?limit=1', permission: 'Webhook Endpoints: Read' },
  { call: 'POST /v1/webhook_endpoints/we_effortless_probe', permission: 'Webhook Endpoints: Write', for: 'registering the doorbell (without it the pull feed alone records payments, every 5 minutes)', optional: true },
  { call: 'GET /v1/products?limit=1', permission: 'Products: Read', catalog: true },
  { call: 'POST /v1/products/ef_effortless_probe', permission: 'Products: Write', catalog: true, for: 'the catalog sync' },
  { call: 'GET /v1/prices?limit=1', permission: 'Prices: Read', catalog: true },
  { call: 'POST /v1/prices/price_effortless_probe', permission: 'Prices: Write', catalog: true, for: 'the catalog sync' },
  { call: 'GET /v1/subscriptions?limit=1', permission: 'Subscriptions: Read', recurring: true },
  { call: 'GET /v1/invoices?limit=1', permission: 'Invoices: Read', recurring: true },
  { call: 'GET /v1/invoice_payments?limit=1', permission: 'Invoices: Read', recurring: true },
  { call: 'GET /v1/billing_portal/configurations?limit=1', permission: 'Customer portal: Read', recurring: true },
  { call: 'POST /v1/billing_portal/sessions', permission: 'Customer portal: Write', recurring: true, for: 'the buyer\'s subscription page' },
  { call: 'GET /v1/tax/settings', permission: 'Tax Settings: Read', tax: true },
];

async function probe(client, { call }) {
  const [method, rest] = call.split(' ');
  const [p, qs] = rest.replace(/^\/v1/, '').split('?');
  try {
    if (method === 'GET') await client.get(p, qs ? Object.fromEntries(new URLSearchParams(qs)) : undefined);
    else await client.post(p, {});
    return { ok: true };
  } catch (e) {
    if (e.status === 403) return { ok: false, message: e.message };
    if (e.status === 401 || e.unreachable) return { ok: false, fatal: true, message: e.message };
    return { ok: true }; // 400 (a required field) or 404 (no such object): the key may make the call
  }
}

const recurringIn = async (ctx) => {
  if (!ctx.catalog) return false;
  try { return (await ctx.db.system(`SELECT bool_or(nullif(trim(coalesce(interval, '')), '') IS NOT NULL) AS r FROM public."${ctx.n.pricesView}"`)).rows[0].r === true; } catch { return false; }
};

/**
 * A published stage without the sign-in seed sits behind the platform's access code. The platform lets through the
 * paths it names in PW_PUBLIC_PATHS (from the manifest's platform.publicPaths); Stripe's doorbell must be one of them.
 * Unknown (an older platform, no PW_PUBLIC_PATHS) or left out: the doorbell is refused, and the pull feed alone
 * records payments, every 5 minutes. Not a refusal: payments still work.
 */
export function doorbellGate(ctx) {
  const env = ctx.env || {};
  if (ctx.stage === 'dev' || ctx.signedIn || !env.PW_ACCESS_CODE) return null;
  const open = env.PW_PUBLIC_PATHS;
  if (open == null) return 'This stage is behind an access code and the platform does not say which paths stay open, so Stripe\'s doorbell may be refused. Payments are still recorded by the feed, within 5 minutes.';
  const paths = String(open).split(',').map((x) => x.trim()).filter(Boolean);
  if (paths.some((x) => { const b = x.replace(/\/+$/, ''); return NOTIFY_PATH === b || NOTIFY_PATH.startsWith(`${b}/`); })) return null;
  return `This stage is behind an access code that does not let ${NOTIFY_PATH} through (PW_PUBLIC_PATHS is "${open}"), so Stripe's doorbell is refused. Payments are still recorded by the feed, within 5 minutes. The seed's manifest asks for it (platform.publicPaths): re-add the seed or ask support.`;
}

/** The whole check. `warnings` and `refusals` are sentences for the owner; `refusals` stop a publish. */
export async function accountCheck(ctx, { recurring: knownRecurring } = {}) {
  const out = { stage: ctx.stage, mode: ctx.keys.want, restrictedKey: ctx.keys.restricted, keys: ctx.keys.problems, warnings: [], refusals: [...ctx.keys.problems] };
  if (!ctx.client) return out;
  const recurring = knownRecurring ?? await recurringIn(ctx);
  const tax = ctx.cfg.collectTax;
  const settled = async (fn) => { try { return { value: await fn() }; } catch (e) { return { error: e }; } };

  const acct = await settled(() => ctx.client.get('/account'));
  if (acct.error) {
    out.refusals.push(acct.error.status === 401 ? `Stripe refused the secret key (${acct.error.message}).` : `Stripe did not answer: ${acct.error.message}`);
    return out;
  }
  const a = acct.value;
  const gate = doorbellGate(ctx);
  if (gate) out.warnings.push(gate);
  out.account = {
    id: a.id, name: a.settings?.dashboard?.display_name || a.business_profile?.name || null, country: a.country, currency: a.default_currency,
    chargesEnabled: a.charges_enabled !== false, detailsSubmitted: a.details_submitted !== false, payoutsEnabled: a.payouts_enabled !== false,
  };
  if (ctx.live && !out.account.chargesEnabled) out.refusals.push(`The live account cannot take payments yet: finish activating it in Stripe (Settings > Business details). ${ctx.stage} does not start until it can.`);
  else if (!ctx.live && !out.account.detailsSubmitted) out.warnings.push('Test payments work now. Before Production can take real money, the account\'s business details must be filled in at Stripe (Settings > Business details).');
  if (ctx.cfg.currency && a.default_currency && ctx.cfg.currency !== a.default_currency) out.warnings.push(`Payments are in ${ctx.cfg.currency.toUpperCase()}; the account's own currency is ${String(a.default_currency).toUpperCase()}. Stripe converts on payout and charges for it.`);

  const taxSettings = await settled(() => ctx.client.get('/tax/settings'));
  const regs = await settled(() => ctx.client.all('/tax/registrations', { status: 'active' }, 200));
  out.tax = {
    status: taxSettings.value?.status || null,
    registrations: (regs.value || []).filter((r) => !r.status || r.status === 'active').map((r) => [r.country, r.country_options?.us?.state].filter(Boolean).join('-')),
    readable: !taxSettings.error,
  };
  if (tax) {
    if (taxSettings.error) out.warnings.push(`Tax is on, but the key may not read the tax settings (${taxSettings.error.message}).`);
    else if (out.tax.status !== 'active') out.warnings.push('Tax is on, but Stripe Tax is not set up yet (Stripe > Settings > Tax: add the head office address): checkout runs without tax until it is.');
    else if (!out.tax.registrations.length) out.warnings.push('Tax is on, but Stripe has no tax registration yet (Stripe > Tax > Registrations): checkout runs without tax until one exists.');
  }

  const pmc = await settled(() => ctx.client.all('/payment_method_configurations', {}, 50));
  const conf = (pmc.value || []).find((c) => c.is_default && c.active) || (pmc.value || [])[0];
  out.paymentMethods = conf ? Object.entries(conf).filter(([, v]) => v && typeof v === 'object' && v.display_preference).filter(([, v]) => v.display_preference.value === 'on' && v.available !== false).map(([k]) => k) : null;

  const portal = await settled(() => ctx.client.all('/billing_portal/configurations', {}, 50));
  out.portal = portal.error ? null : { configurations: portal.value.length, seeds: portal.value.filter((c) => c.metadata?.managed_by === 'effortless').length };

  // Every call the seed makes with these choices.
  out.permissions = [];
  for (const p of PROBES.filter((x) => (!x.catalog || ctx.catalog) && (!x.recurring || recurring) && (!x.tax || tax))) {
    const r = await probe(ctx.client, p);
    out.permissions.push({ call: p.call, permission: p.permission, ok: r.ok, ...(r.ok ? {} : { says: `The key may not ${p.call} (${p.for || 'needed'}): give the restricted key "${p.permission}" in Stripe (Developers > API keys).` }) });
    if (!r.ok) (p.optional ? out.warnings : out.refusals).push(out.permissions.at(-1).says);
  }
  out.fees = feesFor({ recurring, invoices: ctx.cfg.documents === 'invoices', tax, country: a.country });
  if (recurring) out.warnings.push(`${out.fees.lines.find((l) => l.what === 'subscriptions').says} Nothing to turn on: Stripe Billing works on every account.`);
  if (ctx.cfg.documents === 'invoices') out.warnings.push(`${out.fees.lines.find((l) => l.what === 'invoices').says} Nothing to turn on.`);
  out.ready = !out.refusals.length;
  return out;
}
