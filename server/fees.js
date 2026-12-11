// What Stripe charges, in words for the owner, each with its source and the day it was read. Never quoted as a
// promise: the owner's own price is on Stripe's page for their country. Read again before a seed release and
// change `checked` with the numbers.
//
// Billing (subscriptions) and Invoicing have no on/off switch: they work on any account and cost per use. The
// seed never says "not activated"; it says what each costs.
export const FEES = {
  checked: '2026-12-11',
  region: 'US',
  card: { says: 'Card payments: 2.9% + $0.30 each (domestic cards).', source: 'https://stripe.com/pricing' },
  subscriptions: { says: 'Subscriptions: Stripe Billing adds 0.7% of what subscriptions take in, on top of card fees.', source: 'https://stripe.com/billing/pricing' },
  invoices: { says: 'Invoices for one-off payments: Stripe Invoicing adds 0.4% per paid invoice, on top of card fees.', source: 'https://stripe.com/invoicing/pricing' },
  tax: { says: 'Tax: Stripe Tax adds 0.5% per payment where you are registered to collect tax.', source: 'https://stripe.com/tax/pricing' },
};

/** The fees that the owner's choices bring, as sentences with their source. */
export function feesFor({ recurring = false, invoices = false, tax = false, country = 'US' } = {}) {
  const pick = ['card', ...(recurring ? ['subscriptions'] : []), ...(invoices ? ['invoices'] : []), ...(tax ? ['tax'] : [])];
  return {
    checked: FEES.checked,
    note: `Stripe's own price list for the ${FEES.region}, read ${FEES.checked}.${country && country !== FEES.region ? ` Your account is in ${country}: its prices are on the same pages for your country.` : ''}`,
    lines: pick.map((k) => ({ what: k, says: FEES[k].says, source: FEES[k].source })),
  };
}
