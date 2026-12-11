// Step 5: the agent's tools against rulebooks a real project could have, ambiguous on purpose.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { configDir, ROOT } from './helpers.mjs';
import { run, plan, rulebookChecks } from '../scripts/install.mjs';
import { candidates } from '../scripts/candidates.mjs';
import { fragments, render } from '../scripts/fragments.mjs';
import { loadConfig } from '../server/config.js';
import { block, BLOCK_START } from '../server/sql.js';

const t = (Description, schema, data = []) => ({ Description, schema, data });
const raw = (name, datatype = 'string') => ({ name, datatype, type: 'raw' });
const rel = (name, RelatedTo) => ({ name, datatype: 'string', type: 'relationship', RelatedTo });
const calc = (name, formula, datatype = 'string') => ({ name, datatype, type: 'calculated', formula });

// A retreat: registrations owe a worked-out amount; the editor's own SQL is already in the 02b row.
const retreat = () => ({
  Name: 'Retreat', Description: 'x',
  Participants: t('People', [raw('ParticipantId'), raw('FullName'), raw('Email')], [{ ParticipantId: 'p1', FullName: 'Ann', Email: 'ann@x.test' }]),
  Registrations: t('Regs', [raw('RegistrationId'), calc('Name', '={{RegistrationId}}'), rel('Participant', 'Participants'), raw('Fee', 'number'), calc('AmountToPay', '={{Fee}}', 'number'), raw('Deposit', 'number')], []),
  Payments: t('The office\'s own record of cheques', [raw('PaymentId'), rel('Registration', 'Registrations'), raw('Amount', 'number'), raw('Method')], []),
  ERBCustomizations: t('SQL', [raw('ERBCustomizationId'), raw('Name'), raw('CustomizationType'), raw('SQLCode'), raw('SQLTarget')], [
    { ERBCustomizationId: 'f', Name: '02b-customize-functions.sql', CustomizationType: 'Custom', SQLCode: 'CREATE OR REPLACE FUNCTION public.hello() RETURNS text LANGUAGE sql AS $$ SELECT \'hi\' $$;', SQLTarget: 'Postgres' },
  ]),
});
// A club: memberships sold at a monthly and a yearly price; members with emails; no sign-in seed.
const club = () => ({
  Name: 'Club', Description: 'x',
  Members: t('Members', [raw('MemberId'), raw('EmailAddress')], []),
  Memberships: t('What is sold', [raw('MembershipId'), raw('Title'), raw('Price', 'number'), raw('BillingPeriod')], []),
  Volunteers: t('Helpers', [raw('VolunteerId'), raw('ContactEmail')], []),
});

function project(rb, config = {}, { signIn } = {}) {
  const dir = configDir(config, { signIn });
  const root = path.resolve(dir, '..', '..');
  fs.mkdirSync(path.join(root, 'effortless-rulebook'), { recursive: true });
  fs.writeFileSync(path.join(root, 'effortless-rulebook', 'effortless-rulebook.json'), JSON.stringify(rb, null, 2));
  return { dir, root, rulebook: () => JSON.parse(fs.readFileSync(path.join(root, 'effortless-rulebook', 'effortless-rulebook.json'), 'utf8')),
    config: () => JSON.parse(fs.readFileSync(path.join(dir, 'stripe.config.json'), 'utf8')) };
}
const quiet = () => {};
const ROW_SETS = ['--set', 'payTable=Registrations', '--set', 'payAmountField=AmountToPay', '--set', 'peopleTable=Participants', '--set', 'peopleKeyField=ParticipantId', '--set', 'peopleEmailField=Email'];

test('install: a dry run changes nothing and lists the changes; a clash with the project\'s own Payments stops it with the fix', () => {
  const p = project(retreat());
  const before = fs.readFileSync(path.join(p.root, 'effortless-rulebook', 'effortless-rulebook.json'), 'utf8');
  const dry = run([...ROW_SETS], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.equal(dry.write, false);
  assert.match(dry.problems.join('\n'), /The project already has a table Payments of its own\. Give the seed's another name: --set paymentsTable=StripePayments\./);
  assert.equal(fs.readFileSync(path.join(p.root, 'effortless-rulebook', 'effortless-rulebook.json'), 'utf8'), before);
  const refused = run([...ROW_SETS, '--write'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.ok(refused.problems.length);
  assert.deepEqual(p.config(), {}, 'a refused write writes nothing, the config included');
});

test('install: --write puts in the seed\'s tables, the people\'s fields and its SQL block, keeping the project\'s own SQL; a second run has nothing to do', () => {
  const p = project(retreat());
  const sets = [...ROW_SETS, '--set', 'paymentsTable=StripePayments', '--set', 'refundsTable=StripeRefunds'];
  // Dev's copy of the row from an earlier install: deleted, so the next build writes it from the row again.
  fs.mkdirSync(path.join(p.root, 'postgres'), { recursive: true });
  fs.writeFileSync(path.join(p.root, 'postgres', '02b-customize-functions.sql'), '-- >>> effortless-stripe old');
  const w = run([...sets, '--write'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.deepEqual(w.problems, []);
  assert.ok(!fs.existsSync(path.join(p.root, 'postgres', '02b-customize-functions.sql')));
  const rb = p.rulebook();
  assert.deepEqual(rb.StripePayments.schema.slice(0, 4).map((f) => f.name), ['StripePaymentId', 'Name', 'Registration', 'Participant']);
  assert.equal(rb.StripePayments.schema.find((f) => f.name === 'AmountRefunded').formula, '=SUMIFS(StripeRefunds!{{Amount}}, StripeRefunds!{{StripePayment}}, StripePayments!{{StripePaymentId}})');
  assert.equal(rb.StripeRefunds.schema.find((f) => f.name === 'StripePayment').RelatedTo, 'StripePayments');
  assert.deepEqual(rb.StripePayments.data, []);
  assert.equal(rb.Subscriptions, undefined, 'no recurring price: no subscriptions table');
  assert.deepEqual(rb.Payments.schema.map((f) => f.name), ['PaymentId', 'Registration', 'Amount', 'Method'], 'the project\'s own Payments untouched');
  assert.ok(['StripeCustomerId', 'StripePaymentMethodId', 'PaymentMethodLabel'].every((f) => rb.Participants.schema.some((x) => x.name === f)));
  const row = rb.ERBCustomizations.data.find((r) => r.Name === '02b-customize-functions.sql');
  assert.ok(row.SQLCode.startsWith('CREATE OR REPLACE FUNCTION public.hello()'), 'the project\'s SQL first and kept');
  assert.ok(row.SQLCode.includes(block('functions')));
  assert.equal(p.config().paymentsTable, 'StripePayments');
  assert.equal(p.config().payTable, 'Registrations');
  const again = run([...sets], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.deepEqual([again.changes, again.config, again.problems], [[], [], []]);
  assert.deepEqual(again.next, ['Nothing to change. Run doctor.mjs.']);
  // The rows are one line each, as every Effortless tool writes them.
  assert.match(fs.readFileSync(path.join(p.root, 'effortless-rulebook', 'effortless-rulebook.json'), 'utf8'), /\n {6}\{ "name": "StripeCustomerId", "datatype": "string"/);
});

test('install: the catalog only when asked; products and prices checked before they are written; a recurring price brings the subscriptions table', () => {
  const p = project(club(), { guestCheckout: 'true' });
  const sets = ['--set', 'productsTable=Products', '--set', 'pricesTable=ProductPrices'];
  assert.match(run(sets, { cwd: p.root, seedDir: p.dir, log: quiet }).problems.join(' '), /pass --add-catalog/);
  const bad = run([...sets, '--add-catalog', '--product', 'gold|Gold', '--price', 'gm|gold|49|usd|fortnight', '--price', 'x|nope|1|usd|', '--price', 'g2|gold|abc|usd|'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.match(bad.problems.join('\n'), /the interval is blank, day, week, month or year/);
  assert.match(bad.problems.join('\n'), /no Products row nope/);
  assert.match(bad.problems.join('\n'), /the amount is a number/);
  const ok = run([...sets, '--add-catalog', '--product', 'gold|Gold|All of it', '--price', 'gold-monthly|gold|49|usd|month|Monthly', '--price', 'gold-day|gold|5|USD||Day', '--write'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.deepEqual(ok.problems, []);
  assert.match(ok.notes.join(' '), /No table of people: every buyer is a guest/);
  const rb = p.rulebook();
  assert.deepEqual(rb.ProductPrices.data.map((r) => [r.ProductPriceId, r.Product, r.Amount, r.Currency, r.Interval]), [['gold-monthly', 'gold', 49, 'usd', 'month'], ['gold-day', 'gold', 5, 'usd', null]]);
  assert.ok(rb.Subscriptions, 'a monthly price: the subscriptions table');
  assert.equal(rb.Subscriptions.schema.find((f) => f.name === 'ProductPrice').RelatedTo, 'ProductPrices');
  assert.equal(rb.Payments.schema.find((f) => f.name === 'Subscription').RelatedTo, 'Subscriptions');
  assert.deepEqual(rb.Memberships, club().Memberships, 'the project\'s own table is never touched');
  const nobody = project(club());
  assert.match(run(sets, { cwd: nobody.root, seedDir: nobody.dir, log: quiet }).problems.join(' '), /nobody could pay/);
});

test('install: with the sign-in seed, its people are the buyers, and it says when /api/stripe is not let through', () => {
  const p = project(retreat(), {}, { signIn: { usersTable: 'Participants', userKeyField: 'ParticipantId', emailField: 'Email', adminRole: 'office', publicPaths: '/api/server/health' } });
  const r = run(['--set', 'payTable=Registrations', '--set', 'payAmountField=AmountToPay', '--set', 'paymentsTable=StripePayments', '--set', 'refundsTable=StripeRefunds'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.deepEqual(r.problems, []);
  assert.ok(r.changes.includes('add field Participants.StripeCustomerId (written by the server)'));
  assert.match(r.notes.join('\n'), /--set publicPaths=\/api\/server\/health,\/api\/stripe --write/);
  assert.equal(loadConfig(p.dir, {}).ownerRole, 'office');
});

test('the doctor\'s rulebook half: missing, current, and rows that "Save changes" put in a sync table', () => {
  const p = project(retreat());
  const cfg = () => loadConfig(p.dir, {});
  run([...ROW_SETS, '--set', 'paymentsTable=StripePayments', '--set', 'refundsTable=StripeRefunds'], { cwd: p.root, seedDir: p.dir, log: quiet });
  const before = rulebookChecks(p.rulebook(), loadConfig(p.dir, {}, { payTable: 'Registrations', payAmountField: 'AmountToPay', peopleTable: 'Participants', peopleKeyField: 'ParticipantId', peopleEmailField: 'Email', paymentsTable: 'StripePayments', refundsTable: 'StripeRefunds' }));
  assert.equal(before.find((c) => c.id === 'rulebook').ok, false);
  run([...ROW_SETS, '--set', 'paymentsTable=StripePayments', '--set', 'refundsTable=StripeRefunds', '--write'], { cwd: p.root, seedDir: p.dir, log: quiet });
  assert.ok(rulebookChecks(p.rulebook(), cfg()).every((c) => c.ok), JSON.stringify(rulebookChecks(p.rulebook(), cfg())));
  const rb = p.rulebook(); rb.StripePayments.data.push({ StripePaymentId: 'pay-pi_1', Amount: 10 });
  const saved = rulebookChecks(rb, cfg()).find((c) => c.id === 'sync-data');
  assert.match(saved.says, /StripePayments has 1 row\(s\) in the rulebook: it is a sync table/);
  // An edited seed block is current again after install.
  const rb2 = p.rulebook(); const row = rb2.ERBCustomizations.data.find((r) => r.Name === '02b-customize-functions.sql');
  row.SQLCode = row.SQLCode.replace('CREATE SCHEMA IF NOT EXISTS stripe;', 'CREATE SCHEMA IF NOT EXISTS stripe; -- edited by hand');
  assert.ok(plan(rb2, cfg()).changes.some((c) => /update the seed's block/.test(c)));
  assert.ok(row.SQLCode.includes(BLOCK_START));
});

test('candidates: what looks sellable, why, and what to ask', () => {
  const r = candidates(retreat());
  assert.equal(r.rows[0].table, 'Registrations');
  assert.equal(r.rows[0].amountField, 'AmountToPay', 'the worked-out amount before the typed-in deposit');
  assert.equal(r.rows[0].derived, true);
  assert.deepEqual(r.clashes.map((c) => c.table), ['Payments']);
  assert.match(r.doubts.join('\n'), /No sign-in seed: every buyer is a guest/);
  const c = candidates(club());
  assert.equal(c.catalog[0].table, 'Memberships');
  assert.equal(c.catalog[0].recurring, true);
  assert.match(c.catalog[0].why, /carries its own price \(Price\): the seed wants prices in a table of their own/);
  assert.match(c.doubts.join('\n'), /Several tables have emails \(Members, Volunteers\)/);
  const withSignIn = candidates(club(), { signIn: { usersTable: 'Members', userKeyField: 'MemberId', emailField: 'EmailAddress' } });
  assert.deepEqual(withSignIn.people, [{ table: 'Members', key: 'MemberId', email: 'EmailAddress', from: 'the sign-in seed' }]);
  assert.match(candidates({ Name: 'x', Notes: t('n', [raw('NoteId')], []) }).doubts.join(' '), /Nothing looks sellable yet/);
});

test('the fragments are current with server/tables.js', () => {
  for (const [f, o] of Object.entries(fragments())) {
    assert.equal(fs.readFileSync(path.join(ROOT, 'rulebook', f), 'utf8'), render(o), `${f}: run node scripts/fragments.mjs`);
  }
});
