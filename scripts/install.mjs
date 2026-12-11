#!/usr/bin/env node
// Puts the seed into the project's rulebook, from stripe.config.json. A dry run unless --write.
//
//   node server/stripe/scripts/install.mjs [--rulebook <path>] [--write] [--json]
//        [--set key=value ...]            change a setting in stripe.config.json (the mapping, the owner's choices)
//        [--add-catalog]                  add the products and prices tables (only when the project has none)
//        [--subscriptions]                add the subscriptions table now (it is added anyway with a recurring price)
//        [--product "id|Title|Description" ...]                    a product row (the catalog)
//        [--price "id|productId|amount|currency|interval|Title" ...]  a price row (interval blank: one-off)
//
// What it changes, and nothing else:
//   1. stripe.config.json: the --set values.
//   2. The rulebook: the seed's tables it records into (payments, refunds, and subscriptions when something
//      recurs), each kept current with the seed; the catalog tables only when asked; the three Stripe fields on
//      the table of people; the --product and --price rows; and the seed's block in the ERBCustomizations row
//      02b-customize-functions.sql (the stripe schema). The rest of that row is the project's own and is kept.
//   3. Dev's seeded copy of that row (postgres/02b-customize-functions.sql) when it carries the seed's block, so
//      the next build writes it again from the row.
// It prints every change, one line each: that list IS the diff.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTINGS, SEED_DIR, loadConfig, saveConfig, signInSettings } from '../server/config.js';
import { ROWS, block, withBlock, currentBlock } from '../server/sql.js';
import { singular } from '../server/names.js';
import { recordTables, catalogTables, PEOPLE_FIELDS } from '../server/tables.js';
import { args, rulebookPath, findProjectRoot, toRulebookJson, pkOf, field } from './lib.mjs';

const CUSTOMIZATIONS = {
  Description: 'SQL the rulebook\'s field model cannot express, carried with the rulebook to Dev and to every published stage (update-effortless-schema.sql). A row named for a lettered file is that file\'s SQL.',
  schema: [
    { name: 'ERBCustomizationId', datatype: 'string', type: 'raw', nullable: false, Description: 'Stable id of the customization.' },
    { name: 'Name', datatype: 'string', type: 'raw', nullable: false, Description: 'The file it becomes (02b-customize-functions.sql, 04b-customize-policies.sql, ...) or the object an override replaces.' },
    { name: 'CustomizationType', datatype: 'string', type: 'raw', nullable: true, Description: 'FunctionOverride or SchemaOverride for an override; anything for a named file.' },
    { name: 'SQLCode', datatype: 'string', type: 'raw', nullable: true, Description: 'The SQL.' },
    { name: 'SQLTarget', datatype: 'string', type: 'raw', nullable: true, Description: 'Empty or Postgres.' },
  ],
  data: [],
};
const INTERVALS = ['', 'day', 'week', 'month', 'year'];

/** Is this table the seed's own (made by this script), by its marker fields? */
const isSeedTable = (t, marker) => !!t && t.schema.some((f) => f.name === marker);

/** Does the catalog (as the rulebook will be) have a recurring price? */
const hasRecurring = (rb, cfg) => !!(cfg.pricesTable && rb[cfg.pricesTable]?.data?.some((r) => String(r.Interval || '').trim()));

export function plan(rb, cfg, { addCatalog = false, subscriptions = false, products = [], prices = [] } = {}) {
  const changes = []; const problems = []; const notes = [];
  const out = structuredClone(rb);
  const names = (t) => t.schema.map((f) => f.name).join(', ');

  // ---------------------------------------------------------------- what is paid for
  if (cfg.payTable) {
    const t = out[cfg.payTable];
    if (!t) problems.push(`payTable ${cfg.payTable} is not in the rulebook (candidates.mjs lists what could be paid for).`);
    else {
      const amount = field(t, cfg.payAmountField);
      if (!amount) problems.push(`payAmountField: ${cfg.payTable} has no field ${cfg.payAmountField} (it has ${names(t)}).`);
      else if (!['number', 'integer'].includes(amount.datatype)) problems.push(`payAmountField: ${cfg.payTable}.${cfg.payAmountField} is ${amount.datatype}, not a number.`);
      else if (amount.type === 'raw') notes.push(`${cfg.payTable}.${cfg.payAmountField} is typed in, not worked out: once paid it stays due unless the rulebook subtracts what ${cfg.paymentsTable} holds (INTEGRATE.md, step 5).`);
      if (cfg.payDescriptionField && !field(t, cfg.payDescriptionField)) problems.push(`payDescriptionField: ${cfg.payTable} has no field ${cfg.payDescriptionField}.`);
    }
  }

  // ---------------------------------------------------------------- the people
  if (cfg.peopleTable) {
    const t = out[cfg.peopleTable];
    if (!t) problems.push(`peopleTable ${cfg.peopleTable} is not in the rulebook.`);
    else {
      if (!field(t, cfg.peopleKeyField)) problems.push(`peopleKeyField: ${cfg.peopleTable} has no field ${cfg.peopleKeyField} (it has ${names(t)}).`);
      if (cfg.peopleEmailField && !field(t, cfg.peopleEmailField)) problems.push(`peopleEmailField: ${cfg.peopleTable} has no field ${cfg.peopleEmailField}.`);
      for (const f of PEOPLE_FIELDS) {
        const had = field(t, f.name);
        if (!had) { t.schema.push(structuredClone(f)); changes.push(`add field ${cfg.peopleTable}.${f.name} (written by the server)`); }
        else if (had.type !== 'raw' || had.datatype !== 'string') problems.push(`${cfg.peopleTable}.${f.name} exists but is not a plain text field; the seed writes it.`);
      }
    }
  } else notes.push('No table of people: every buyer is a guest (guestCheckout must be true), and no card is saved.');
  if (!cfg.peopleTable && !cfg.guestCheckout) problems.push('No table of people and guestCheckout is false: nobody could pay. Map peopleTable (the sign-in seed\'s table) or --set guestCheckout=true.');

  // ---------------------------------------------------------------- the catalog
  if (cfg.productsTable) {
    const frag = catalogTables(cfg);
    for (const [name, want] of Object.entries(frag)) {
      if (!out[name]) {
        if (addCatalog) { out[name] = structuredClone(want); changes.push(`add table ${name} (${names(want)})`); }
        else problems.push(`${name} is not in the rulebook. Map ${name === cfg.productsTable ? 'productsTable' : 'pricesTable'} to the project's own table, or pass --add-catalog to add ${Object.keys(frag).join(' and ')}.`);
        continue;
      }
      const t = out[name];
      if (pkOf(t) !== pkOf(want)) notes.push(`${name}'s first field is ${pkOf(t)}; the seed reads ${pkOf(want)} as its id`);
      for (const f of want.schema) {
        if (f.name === 'Name' || field(t, f.name)) continue;
        if (f.name === pkOf(want)) { problems.push(`${name} has no field ${f.name} (its id): name its first field ${f.name}.`); continue; }
        t.schema.push(structuredClone(f));
        changes.push(`add field ${name}.${f.name} (the catalog reads it)`);
      }
    }
    const P = out[cfg.productsTable]; const R = out[cfg.pricesTable];
    for (const spec of products) {
      const [id, title, description] = spec.split('|').map((s) => (s ?? '').trim());
      if (!P) break;
      if (!/^[A-Za-z0-9_.-]{1,60}$/.test(id || '')) { problems.push(`--product "${spec}": the id is letters, digits, _ . - (it becomes Stripe's id)`); continue; }
      if (P.data.some((r) => r[pkOf(P)] === id)) { notes.push(`${cfg.productsTable} ${id} is already there: left as it is`); continue; }
      P.data.push({ [pkOf(P)]: id, Title: title || id, ...(description ? { Description: description } : {}), IsActive: true });
      changes.push(`add ${cfg.productsTable} row ${id} (${title || id})`);
    }
    for (const spec of prices) {
      const [id, product, amount, currency, interval, title] = spec.split('|').map((s) => (s ?? '').trim());
      if (!R) break;
      if (!/^[A-Za-z0-9_.-]{1,60}$/.test(id || '')) { problems.push(`--price "${spec}": the id is letters, digits, _ . -`); continue; }
      if (!P?.data.some((r) => r[pkOf(P)] === product)) { problems.push(`--price "${spec}": no ${cfg.productsTable} row ${product}`); continue; }
      if (!(Number(amount) >= 0) || amount === '') { problems.push(`--price "${spec}": the amount is a number in the currency's major unit (49.00)`); continue; }
      if (currency && !/^[a-z]{3}$/i.test(currency)) { problems.push(`--price "${spec}": the currency is three letters`); continue; }
      if (!INTERVALS.includes(String(interval || '').toLowerCase())) { problems.push(`--price "${spec}": the interval is blank, day, week, month or year`); continue; }
      if (R.data.some((r) => r[pkOf(R)] === id)) { notes.push(`${cfg.pricesTable} ${id} is already there: left as it is (change its amount in the rulebook)`); continue; }
      R.data.push({ [pkOf(R)]: id, [singular(cfg.productsTable)]: product, ...(title ? { Title: title } : {}), Amount: Number(amount), Currency: (currency || cfg.currency || '').toLowerCase() || null, Interval: String(interval || '').toLowerCase() || null, IsActive: true });
      changes.push(`add ${cfg.pricesTable} row ${id} (${amount} ${(currency || cfg.currency || '').toUpperCase()}${interval ? ` every ${interval}` : ''})`);
    }
  }

  // ---------------------------------------------------------------- the tables the seed records into
  const recurring = subscriptions || hasRecurring(out, cfg) || isSeedTable(out[cfg.subscriptionsTable], 'CancelAtPeriodEnd');
  const want = recordTables(cfg, { recurring });
  const markers = { [cfg.paymentsTable]: 'StripePaymentIntentId', [cfg.refundsTable]: 'StripeRefundId', [cfg.subscriptionsTable]: 'CancelAtPeriodEnd' };
  // A refund's marker: the seed's refunds table links to the payments table and has RefundedAt.
  const seedMarker = (name, t) => (name === cfg.refundsTable ? !!t && t.schema.some((f) => f.name === 'RefundedAt') : isSeedTable(t, markers[name]));
  for (const [name, w] of Object.entries(want)) {
    const t = out[name];
    if (!t) {
      out[name] = structuredClone(w);
      changes.push(`add table ${name} (${names(w)}): a sync table, written by the server`);
      continue;
    }
    if (!seedMarker(name, t)) {
      const setting = name === cfg.paymentsTable ? 'paymentsTable' : name === cfg.refundsTable ? 'refundsTable' : 'subscriptionsTable';
      problems.push(`The project already has a table ${name} of its own. Give the seed's another name: --set ${setting}=Stripe${name}.`);
      continue;
    }
    // The seed's own: kept current with this version (new fields added; the project's additions kept).
    for (const f of w.schema) {
      const had = field(t, f.name);
      if (!had) { t.schema.push(structuredClone(f)); changes.push(`add field ${name}.${f.name}`); }
      else if (f.type !== 'raw' && (had.formula !== f.formula || had.type !== f.type)) { Object.assign(had, { type: f.type, formula: f.formula, datatype: f.datatype }); changes.push(`update ${name}.${f.name} (${f.formula})`); }
    }
    if (t.data.length) notes.push(`${name} has ${t.data.length} row(s) in the rulebook: it is a sync table and should have none. Rows got there through the editor's "Save changes"; take them out (the database keeps the real ones).`);
  }

  // ---------------------------------------------------------------- the SQL row
  if (!problems.length) {
    if (!out.ERBCustomizations) {
      out.ERBCustomizations = structuredClone(CUSTOMIZATIONS);
      changes.push('add table ERBCustomizations (the rulebook\'s place for SQL)');
    }
    const ct = out.ERBCustomizations;
    const pk = pkOf(ct);
    const { name, at } = ROWS.functions;
    const wantSql = block('functions');
    const rows = ct.data.filter((r) => r.Name === name);
    if (rows.length > 1) notes.push(`${rows.length} ERBCustomizations rows are named ${name}; the build uses one. The seed's block goes in the first; merge the others into it.`);
    const row = rows[0];
    if (!row) {
      ct.data.push({ [pk]: name.replace(/\.sql$/, ''), Name: name, CustomizationType: 'Custom', SQLCode: withBlock('', wantSql, at), SQLTarget: 'Postgres' });
      changes.push(`add ERBCustomizations row ${name} (the seed's stripe schema)`);
    } else if (currentBlock(row.SQLCode) !== wantSql) {
      const had = currentBlock(row.SQLCode);
      row.SQLCode = withBlock(row.SQLCode, wantSql, at);
      if (row.SQLTarget && !/^postgres$/i.test(row.SQLTarget)) notes.push(`${name}: SQLTarget is ${row.SQLTarget}; the build reads only empty or Postgres`);
      changes.push(`${had ? 'update' : 'add'} the seed's block in ERBCustomizations row ${name}${had ? '' : ' (the project\'s own SQL in it is kept)'}`);
    }
  }
  return { rulebook: out, changes, problems, notes, recurring };
}

/** For the doctor: the rulebook's half, as checks. */
export function rulebookChecks(rb, cfg) {
  const p = plan(rb, cfg);
  const c = (id, ok, says, fix) => ({ id, ok: !!ok, says, ...(ok ? {} : { fix }) });
  const pending = p.changes.filter((x) => !/^add (ProductPrices|Products|\w+) row /.test(x));
  return [
    c('mapping', !p.problems.length, p.problems.length ? `The mapping does not fit the rulebook: ${p.problems.join(' ')}` : 'Every mapped table and field is in the rulebook',
      'Run candidates.mjs, then install.mjs --set ... (dry run, then --write).'),
    c('rulebook', !p.problems.length && !pending.length, pending.length ? `The rulebook lacks the seed's part: ${pending.join('; ')}` : 'The seed\'s tables, fields and SQL row are in the rulebook and current',
      'Run install.mjs --write, then rebuild.'),
    ...p.notes.filter((n) => /sync table and should have none/.test(n)).map((n) => c('sync-data', false, n, 'Delete those rows from the rulebook\'s data (never the database), and do not use the editor\'s "Save changes" on the seed\'s tables.')),
  ];
}

function parseSets(values) {
  const out = {};
  for (const v of values) {
    const i = v.indexOf('=');
    if (i < 1) throw new Error(`--set ${v}: write key=value`);
    const k = v.slice(0, i).trim();
    if (!SETTINGS.some((s) => s.key === k)) throw new Error(`--set ${k}: not a setting (see effortless-seed.json; settings: ${SETTINGS.map((s) => s.key).join(', ')})`);
    out[k] = v.slice(i + 1).trim();
  }
  return out;
}

export function run(argv, { cwd = process.cwd(), seedDir = SEED_DIR, log = console.log } = {}) {
  const a = args(argv);
  const file = rulebookPath(a.value('--rulebook'), cwd) || rulebookPath(null, seedDir);
  if (!file || !fs.existsSync(file)) throw new Error('No rulebook found: run inside the project or pass --rulebook <path to effortless-rulebook.json>');
  const sets = parseSets(a.values('--set'));
  const before = loadConfig(seedDir, {});
  const cfg = loadConfig(seedDir, {}, sets); // checked as it will be written
  const rb = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = plan(rb, cfg, { addCatalog: a.flag('--add-catalog'), subscriptions: a.flag('--subscriptions'), products: a.values('--product'), prices: a.values('--price') });
  const configChanges = Object.keys(sets).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(cfg[k]))
    .map((k) => `set ${k} = ${JSON.stringify(cfg[k])} (was ${JSON.stringify(before[k])})`);
  if (cfg.signInSeed) {
    const ml = signInSettings(seedDir);
    const open = String(ml?.publicPaths || '').split(',').map((s) => s.trim());
    if (!open.includes('/api/stripe')) result.notes.push(`The sign-in seed does not let /api/stripe through yet: node server/magic-links/scripts/install.mjs --set publicPaths=${[...open.filter(Boolean), '/api/stripe'].join(',')} --write`);
  }

  const root = findProjectRoot(path.dirname(file)) || path.dirname(path.dirname(file));
  const stale = Object.values(ROWS).map((r) => path.join(root, 'postgres', r.name))
    .filter((p) => fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('effortless-stripe'));

  const report = {
    rulebook: path.relative(cwd, file) || file, write: a.flag('--write'),
    config: configChanges, changes: result.changes, problems: result.problems, notes: result.notes,
    staleDevFiles: stale.map((p) => path.relative(cwd, p)),
  };
  const nothing = !configChanges.length && !result.changes.length;
  if (a.flag('--write') && !result.problems.length) {
    if (configChanges.length) saveConfig(seedDir, Object.fromEntries(Object.keys(sets).map((k) => [k, cfg[k]])));
    if (result.changes.length) fs.writeFileSync(file, toRulebookJson(result.rulebook));
    if (result.changes.length) for (const p of stale) fs.rmSync(p);
  }
  report.next = result.problems.length ? ['Fix the problems above (candidates.mjs shows what the project has), then run this again.']
    : nothing ? ['Nothing to change. Run doctor.mjs.']
      : a.flag('--write') ? ['Rebuild (the editor\'s Rebuild, or effortless build), then run doctor.mjs.']
        : ['Dry run: say these changes to the person, then run again with --write.'];

  if (a.flag('--json')) log(JSON.stringify(report, null, 2));
  else {
    log(`${report.write ? 'Writing' : 'Dry run'}: ${report.rulebook}`);
    for (const c of report.config) log(`  config  ${c}`);
    for (const c of report.changes) log(`  rulebook  ${c}`);
    for (const p of report.staleDevFiles) log(`  delete  ${p} (Dev's copy of an old row; the next build writes it again)`);
    for (const n of report.notes) log(`  note  ${n}`);
    for (const p of report.problems) log(`  PROBLEM  ${p}`);
    for (const n of report.next) log(n);
  }
  return report;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const r = run(process.argv.slice(2));
    process.exitCode = r.problems.length ? 1 : 0;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
