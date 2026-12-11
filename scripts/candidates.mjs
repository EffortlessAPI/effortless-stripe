#!/usr/bin/env node
// What in this rulebook looks sellable, for the agent to propose to the owner (INTEGRATE.md step 2). It reads the
// rulebook only; it decides nothing. Each candidate says why, and the doubts are said too.
//
//   node server/stripe/scripts/candidates.mjs [--rulebook <path>] [--json]
//
//   rows:     tables with an amount the app could take payment for (a number field named like Amount, Due, Fee,
//             Total, Balance, Price, Cost), the derived ones first: "pay what this registration owes"
//   catalog:  tables that look like things sold at a price (Products, Plans, Memberships, Tickets...), and whether a
//             prices table or an amount on the row is there
//   people:   the sign-in seed's table of people (when it is installed), else tables with an email field
//   clashes:  tables named like the seed's own (Payments, Refunds, Subscriptions) that are the project's: the seed's
//             then need other names
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SEED_DIR, signInSettings } from '../server/config.js';
import { args, rulebookPath, tables, pkOf } from './lib.mjs';

const MONEY = /(amount|due|fee|total|balance|price|cost|owed|owing|charge|toPay)/i;
const SOLD = /^(products?|plans?|memberships?|tickets?|passes|packages?|offerings?|items?|courses?|services?|subscriptions?Plans?|tiers?|levels?)$/i;
const PRICES = /prices?$|pricing|rates?$|tiers?$/i;

export function candidates(rb, { signIn = null } = {}) {
  const all = tables(rb).filter(([name]) => !/^ERB/.test(name) && !/^__/.test(name));
  const rows = []; const catalog = []; const people = []; const clashes = []; const doubts = [];
  for (const [name, t] of all) {
    const money = t.schema.filter((f) => ['number', 'integer'].includes(f.datatype) && MONEY.test(f.name));
    if (money.length && !SOLD.test(name) && !PRICES.test(name)) {
      const ranked = money.map((f) => ({ field: f.name, type: f.type, score: (f.type === 'raw' ? 0 : 2) + (/due|toPay|balance|owed|owing/i.test(f.name) ? 2 : 0) })).sort((a, b) => b.score - a.score);
      rows.push({ table: name, amountField: ranked[0].field, derived: ranked[0].type !== 'raw', alternatives: ranked.slice(1).map((r) => r.field), rows: t.data.length,
        why: `${name}.${ranked[0].field} is ${ranked[0].type === 'raw' ? 'a typed-in' : 'a worked-out'} amount` });
    }
    if (SOLD.test(name) || (PRICES.test(name) && t.schema.some((f) => f.type === 'relationship'))) {
      const amount = t.schema.find((f) => ['number', 'integer'].includes(f.datatype) && MONEY.test(f.name));
      const pricesTable = all.find(([n2, t2]) => n2 !== name && PRICES.test(n2) && t2.schema.some((f) => f.type === 'relationship' && f.RelatedTo === name));
      catalog.push({ table: name, key: pkOf(t), rows: t.data.length, amountField: amount?.name || null, pricesTable: pricesTable?.[0] || null,
        recurring: t.schema.some((f) => /interval|period|billing|monthly|yearly|recurr/i.test(f.name)),
        why: pricesTable ? `${name} with prices in ${pricesTable[0]}` : amount ? `${name} carries its own price (${amount.name}): the seed wants prices in a table of their own (one row each, so a product can have a monthly and a yearly price)` : `${name} looks like something sold, with no price yet` });
    }
    if (t.schema.some((f) => /e-?mail/i.test(f.name))) people.push({ table: name, key: pkOf(t), email: t.schema.find((f) => /e-?mail/i.test(f.name)).name, rows: t.data.length });
    if (/^(payments|refunds|subscriptions)$/i.test(name) && !t.schema.some((f) => /^Stripe(PaymentIntent|Customer)Id$|^RefundedAt$|^CancelAtPeriodEnd$/.test(f.name))) {
      clashes.push({ table: name, says: `${name} is the project's own: install with --set ${name.toLowerCase().replace(/s$/, '')}sTable=Stripe${name}` });
    }
  }
  const signInPeople = signIn?.usersTable && rb[signIn.usersTable] ? { table: signIn.usersTable, key: signIn.userKeyField, email: signIn.emailField, from: 'the sign-in seed' } : null;
  if (rows.length > 1) doubts.push(`More than one table has an amount (${rows.map((r) => r.table).join(', ')}): ask which the app takes payment for.`);
  if (rows.some((r) => !r.derived)) doubts.push(`${rows.filter((r) => !r.derived).map((r) => `${r.table}.${r.amountField}`).join(', ')} is typed in: once paid it stays due unless the rulebook subtracts what the payments table holds. Propose a worked-out AmountToPay.`);
  if (!rows.length && !catalog.length) doubts.push('Nothing looks sellable yet: ask the owner what is sold, then add a catalog (--add-catalog) or an amount to pay on the table it belongs to.');
  if (!signInPeople && people.length > 1) doubts.push(`Several tables have emails (${people.map((p) => p.table).join(', ')}) and no sign-in seed says which are the people who sign in.`);
  if (!signInPeople) doubts.push('No sign-in seed: every buyer is a guest (guestCheckout=true), no card is saved, and the owner page opens in Dev only. Ask whether to add sign-in first.');
  return { rows: rows.sort((a, b) => Number(b.derived) - Number(a.derived)), catalog, people: signInPeople ? [signInPeople] : people, clashes, doubts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = args();
  const file = rulebookPath(a.value('--rulebook'), SEED_DIR) || rulebookPath(a.value('--rulebook'), process.cwd());
  if (!file || !fs.existsSync(file)) { console.error('No rulebook found: run inside the project or pass --rulebook'); process.exit(2); }
  const out = candidates(JSON.parse(fs.readFileSync(file, 'utf8')), { signIn: signInSettings(SEED_DIR) });
  if (a.flag('--json')) console.log(JSON.stringify(out, null, 2));
  else {
    console.log('Paid for by a row:');
    for (const r of out.rows) console.log(`  ${r.table}: ${r.why}${r.alternatives.length ? ` (also: ${r.alternatives.join(', ')})` : ''}  -> --set payTable=${r.table} --set payAmountField=${r.amountField}`);
    if (!out.rows.length) console.log('  (none)');
    console.log('Sold from a catalog:');
    for (const c of out.catalog) console.log(`  ${c.table}: ${c.why}${c.recurring ? '; looks recurring' : ''}`);
    if (!out.catalog.length) console.log('  (none)');
    console.log('People:');
    for (const p of out.people) console.log(`  ${p.table} (${p.key}, ${p.email})${p.from ? `, from ${p.from}` : ''}`);
    for (const c of out.clashes) console.log(`CLASH  ${c.says}`);
    for (const d of out.doubts) console.log(`ASK    ${d}`);
  }
}
