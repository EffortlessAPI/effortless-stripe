// Amounts: the rulebook keeps the currency's major unit (49.00 dollars), Stripe its minor unit (4900 cents).
// Some currencies have no minor unit at Stripe (JPY 500 is 500 yen): https://docs.stripe.com/currencies#zero-decimal
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

export const toMinor = (amount, currency) => Math.round(Number(amount) * (ZERO_DECIMAL.has(String(currency).toLowerCase()) ? 1 : 100));
export const fromMinor = (minor, currency) => Number(minor) / (ZERO_DECIMAL.has(String(currency).toLowerCase()) ? 1 : 100);
export const format = (amount, currency) => {
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency).toUpperCase() }).format(Number(amount)); } catch { return `${amount} ${currency}`; }
};
