// The seed's tables and fields, in rulebook terms: the one description the rulebook fragments, the install script,
// the doctor and the tests are made from. The tables it records into (payments, refunds, subscriptions) are the
// seed's own, by the names in stripe.config.json; their link fields are named after the table they point at
// (convention: the FK is singular and on the child), so they depend on the mapping.
import { singular } from './names.js';

const raw = (name, datatype, Description, extra = {}) => ({ name, datatype, type: 'raw', nullable: true, Description, ...extra });
const rel = (name, RelatedTo, Description) => ({ name, datatype: 'string', type: 'relationship', RelatedTo, nullable: true, Description });
const calc = (name, datatype, formula, Description) => ({ name, datatype, type: 'calculated', formula, nullable: true, Description });
const agg = (name, datatype, formula, Description) => ({ name, datatype, type: 'aggregation', formula, nullable: true, Description });

/** Fields the seed adds to the project's own table of people. */
export const PEOPLE_FIELDS = [
  raw('StripeCustomerId', 'string', 'The person at Stripe (cus_...), made the first time they pay. Written by the server only.'),
  raw('StripePaymentMethodId', 'string', 'The card they chose to save on Stripe\'s page (pm_...), or empty. The card number never reaches the app.'),
  raw('PaymentMethodLabel', 'string', 'The saved card as people read it: "Visa ending 4242".'),
];

/** Products and prices: added only when the project sells from a catalog and has no such tables. */
export function catalogTables(cfg) {
  const P = cfg.productsTable; const R = cfg.pricesTable;
  const pId = `${singular(P)}Id`; const rId = `${singular(R)}Id`;
  return {
    [P]: {
      Description: 'What is sold from the catalog. Synced to Stripe on every server start: the rulebook wins, a change made in Stripe is put back.',
      schema: [
        raw(pId, 'string', 'Stable id: Stripe\'s product is made from it. Never change it once sold.', { nullable: false }),
        calc('Name', 'string', '={{Title}}', 'The product\'s title.'),
        raw('Title', 'string', 'What the buyer sees on Stripe\'s page and the receipt.'),
        raw('Description', 'string', 'One or two sentences under the title on Stripe\'s page.'),
        raw('IsActive', 'boolean', 'false: no longer sold (archived at Stripe). Existing subscriptions keep running.'),
      ],
      data: [],
    },
    [R]: {
      Description: 'The prices a product is sold at. A price is sold by its id. A changed amount, currency or interval becomes a new price at Stripe; subscriptions keep the price they started on.',
      schema: [
        raw(rId, 'string', 'Stable id: the app sells this price by it (Stripe lookup key). Never change it once sold.', { nullable: false }),
        calc('Name', 'string', `=${'{{Title}}'}`, 'The price as people read it.'),
        rel(singular(P), P, 'The product this is a price of.'),
        raw('Title', 'string', 'How this price is called (Monthly, Early bird). Optional.'),
        raw('Amount', 'number', 'In the currency\'s major unit: 49.00 is forty-nine dollars.'),
        raw('Currency', 'string', 'Three letters, lower case: usd, eur.'),
        raw('Interval', 'string', 'Blank for a one-off payment; day, week, month or year for a subscription.'),
        raw('IntervalCount', 'integer', 'Every how many intervals (3 with month: quarterly). Blank is 1.'),
        raw('IsActive', 'boolean', 'false: no longer sold (archived at Stripe). Existing subscriptions keep it.'),
      ],
      data: [],
    },
  };
}

/** The tables the server records into. data stays [] in the rulebook: these are sync tables, written by the server. */
export function recordTables(cfg, { recurring = false } = {}) {
  const Pay = cfg.paymentsTable; const Ref = cfg.refundsTable; const Sub = cfg.subscriptionsTable;
  const links = (what) => [
    ...(cfg.payTable && what !== 'subscription' ? [rel(singular(cfg.payTable), cfg.payTable, `The ${singular(cfg.payTable)} this paid for.`)] : []),
    ...(cfg.peopleTable ? [rel(singular(cfg.peopleTable), cfg.peopleTable, 'Who paid, when they were signed in. Empty for a guest.')] : []),
    ...(cfg.pricesTable ? [rel(singular(cfg.pricesTable), cfg.pricesTable, 'The catalog price bought, when it was one.')] : []),
  ];
  const out = {
    [Pay]: {
      Description: 'Payments Stripe reported, one row each, written by the server (Stripe\'s page, a saved card, a subscription\'s invoice). Do not edit: the editor\'s "Save changes" must not be used on this table.',
      schema: [
        raw(`${singular(Pay)}Id`, 'string', 'pay-<Stripe id>: made from Stripe\'s id, so the same payment is never written twice.', { nullable: false }),
        calc('Name', 'string', '={{Description}}', 'What was paid for.'),
        ...links('payment'),
        ...(recurring ? [rel(singular(Sub), Sub, 'The subscription this paid a period of.')] : []),
        raw('Description', 'string', 'What was paid for, as on Stripe\'s page.'),
        raw('Amount', 'number', 'What came in, in the currency\'s major unit.'),
        raw('Currency', 'string', 'Three letters, lower case.'),
        raw('Quantity', 'integer', 'How many of the price, for a catalog purchase.'),
        raw('BuyerEmail', 'string', 'The email the buyer gave Stripe.'),
        raw('PaidAt', 'datetime', 'When Stripe took the money.'),
        raw('StripePaymentIntentId', 'string', 'pi_...: what a refund goes back through.'),
        raw('StripeCheckoutSessionId', 'string', 'cs_...: the payment page, when there was one.'),
        raw('StripeInvoiceId', 'string', 'in_...: the invoice, when there is one.'),
        raw('StripeCustomerId', 'string', 'cus_...'),
        raw('IsLive', 'boolean', 'true: real money (a live key). false: a test payment.'),
        raw('Stage', 'string', 'The stage that recorded it.'),
        agg('AmountRefunded', 'number', `=SUMIFS(${Ref}!{{Amount}}, ${Ref}!{{${singular(Pay)}}}, ${Pay}!{{${singular(Pay)}Id}})`, 'What has gone back to the card.'),
        calc('RefundableAmount', 'number', '={{Amount}} - COALESCE({{AmountRefunded}}, 0)', 'What can still be refunded.'),
      ],
      data: [],
    },
    [Ref]: {
      Description: 'Refunds, one row each, linked to the payment they give back (never a negative payment). Written by the server, whether the app or Stripe\'s dashboard made the refund.',
      schema: [
        raw(`${singular(Ref)}Id`, 'string', 'Stripe\'s refund id (re_...).', { nullable: false }),
        calc('Name', 'string', '={{Reason}}', 'Why, when given.'),
        rel(singular(Pay), Pay, 'The payment given back.'),
        raw('Amount', 'number', 'What went back, in the currency\'s major unit.'),
        raw('Currency', 'string', 'Three letters, lower case.'),
        raw('Status', 'string', 'Stripe\'s: pending, succeeded, failed, canceled.'),
        raw('Reason', 'string', 'Why, when given.'),
        raw('RefundedAt', 'datetime', 'When the refund was made.'),
        raw('IsLive', 'boolean', 'true: real money.'),
        raw('Stage', 'string', 'The stage that recorded it.'),
      ],
      data: [],
    },
  };
  if (recurring) {
    out[Sub] = {
      Description: 'Subscriptions as Stripe reports them, one row each. Whether someone has one running is IsActive. Written by the server only.',
      schema: [
        raw(`${singular(Sub)}Id`, 'string', 'Stripe\'s subscription id (sub_...).', { nullable: false }),
        calc('Name', 'string', '={{Status}}', 'Its state.'),
        ...links('subscription'),
        raw('Status', 'string', 'Stripe\'s: active, trialing, past_due, unpaid, canceled, incomplete, incomplete_expired, paused.'),
        raw('Quantity', 'integer', 'How many.'),
        raw('BuyerEmail', 'string', 'The email the buyer gave Stripe.'),
        raw('CurrentPeriodEnd', 'datetime', 'Paid up to.'),
        raw('CancelAtPeriodEnd', 'boolean', 'true: ends at CurrentPeriodEnd, not renewed.'),
        raw('StartedAt', 'datetime', 'When it began.'),
        raw('EndedAt', 'datetime', 'When it ended, if it has.'),
        raw('StripeCustomerId', 'string', 'cus_...'),
        raw('IsLive', 'boolean', 'true: real money.'),
        raw('Stage', 'string', 'The stage that recorded it.'),
        calc('IsActive', 'boolean', '=OR({{Status}} = "active", {{Status}} = "trialing")', 'Running and paid: what unlocks what it is for.'),
      ],
      data: [],
    };
  }
  return out;
}
