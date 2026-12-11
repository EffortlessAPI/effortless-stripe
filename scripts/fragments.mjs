#!/usr/bin/env node
// Writes rulebook/*.fragment.json from server/tables.js, for one example mapping (Participants pay for
// Registrations; a catalog of Products and ProductPrices). The fragments are what install.mjs adds, shown for that
// mapping: the link fields are named after the tables a project maps, so install.mjs makes each project's own.
// test/scripts.test.mjs checks the files are current.   node scripts/fragments.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordTables, catalogTables } from '../server/tables.js';

export const EXAMPLE = { payTable: 'Registrations', peopleTable: 'Participants', productsTable: 'Products', pricesTable: 'ProductPrices',
  paymentsTable: 'Payments', refundsTable: 'Refunds', subscriptionsTable: 'Subscriptions' };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function fragments() {
  const rec = recordTables(EXAMPLE, { recurring: true }); const cat = catalogTables(EXAMPLE);
  return {
    'payments.fragment.json': { Payments: rec.Payments, Refunds: rec.Refunds },
    'subscriptions.fragment.json': { Subscriptions: rec.Subscriptions },
    'catalog.fragment.json': cat,
  };
}
export const render = (o) => `${JSON.stringify({ _comment: 'Made by scripts/fragments.mjs for an example mapping (Participants pay for Registrations); install.mjs writes the same tables named for the project\'s own mapping.', ...o }, null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [f, o] of Object.entries(fragments())) fs.writeFileSync(path.join(ROOT, 'rulebook', f), render(o));
  console.log('rulebook/*.fragment.json written');
}
