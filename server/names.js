// Rulebook names -> the names Postgres holds. The mapping in magic-links.config.json is in
// RULEBOOK names (AppUsers, EmailAddress); the SQL this seed writes needs the physical ones.
//
// snake() MUST stay byte-identical to `snake` in rulebook-to-node-postgres-api's db.js, which
// itself mirrors SnakeCase() in rulebook-to-postgres. That tool creates the tables; a guess that
// differs is a 42P01 "relation does not exist" at sign-in, not a build error.
export const snake = (s) =>
  s
    .replace(/([A-Z]+s)([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+?)([A-Z](?!s$|s(?=[A-Z]))[a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .toLowerCase()
    .replace(/^_+|_+$/g, '');


export const quoteIdent = (s) => `"${String(s).replace(/"/g, '""')}"`;

/** Registrations -> Registration, Categories -> Category, Classes -> Class: the name of a link field to a table. */
export const singular = (t) => (/ies$/.test(t) ? t.replace(/ies$/, 'y') : /(ss|sh|ch|x)es$/.test(t) ? t.replace(/es$/, '') : /s$/.test(t) && !/ss$/.test(t) ? t.slice(0, -1) : t);

/** Every physical name the server and the SQL need, from the config (rulebook names -> Postgres names). */
export function physical(cfg) {
  const col = (f) => (f ? snake(f) : null);
  const view = (t) => (t ? `vw_${snake(t)}` : null);
  return {
    payTable: cfg.payTable ? snake(cfg.payTable) : null,
    payView: view(cfg.payTable),
    payAmount: col(cfg.payAmountField),
    payDescription: col(cfg.payDescriptionField),
    // On the seed's tables, the link to the table paid for is named after it (Registrations -> Registration).
    payLink: cfg.payTable ? snake(singular(cfg.payTable)) : null,
    people: cfg.peopleTable ? snake(cfg.peopleTable) : null,
    peopleView: view(cfg.peopleTable),
    personKey: col(cfg.peopleKeyField),
    personEmail: col(cfg.peopleEmailField),
    products: cfg.productsTable ? snake(cfg.productsTable) : null,
    productKey: cfg.productsTable ? snake(`${singular(cfg.productsTable)}Id`) : null,
    productsView: view(cfg.productsTable),
    productLink: cfg.productsTable ? snake(singular(cfg.productsTable)) : null,
    prices: cfg.pricesTable ? snake(cfg.pricesTable) : null,
    priceKey: cfg.pricesTable ? snake(`${singular(cfg.pricesTable)}Id`) : null,
    pricesView: view(cfg.pricesTable),
    priceLink: cfg.pricesTable ? snake(singular(cfg.pricesTable)) : null,
    buyerLink: cfg.peopleTable ? snake(singular(cfg.peopleTable)) : null,
    payments: snake(cfg.paymentsTable),
    paymentKey: snake(`${singular(cfg.paymentsTable)}Id`),
    paymentsView: view(cfg.paymentsTable),
    paymentLink: snake(singular(cfg.paymentsTable)),
    refunds: snake(cfg.refundsTable),
    refundKey: snake(`${singular(cfg.refundsTable)}Id`),
    refundsView: view(cfg.refundsTable),
    subscriptions: snake(cfg.subscriptionsTable),
    subscriptionKey: snake(`${singular(cfg.subscriptionsTable)}Id`),
    subscriptionsView: view(cfg.subscriptionsTable),
    subscriptionLink: snake(singular(cfg.subscriptionsTable)),
  };
}
