// The settings: every one is declared in effortless-seed.json (`replacements`), with its default,
// description and example. stripe.config.json holds the project's answers (PUBLIC values only). No
// key lives in either file: the keys are the stage's Secrets, read from the environment (keys.js).
//
// When the sign-in seed sits beside this one (server/magic-links), the blank people settings and the
// owner role are read from its answers, so the two seeds agree about who a person is.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SEED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST = JSON.parse(fs.readFileSync(path.join(SEED_DIR, 'effortless-seed.json'), 'utf8'));
export const SETTINGS = MANIFEST.replacements;

const RULEBOOK_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_SETTINGS = ['payTable', 'payAmountField', 'payDescriptionField', 'productsTable', 'pricesTable',
  'peopleTable', 'peopleKeyField', 'peopleEmailField', 'paymentsTable', 'refundsTable', 'subscriptionsTable'];

// A question the CLI has not answered still reads as its token: the key between two dollar signs.
export const unanswered = (v) => typeof v === 'string' && /\$[A-Za-z][A-Za-z0-9-]*\$/.test(v);

// A yes/no setting is a choice of true / false: the platform's seed registry has no boolean type.
export const isYesNo = (setting) => setting.valueType === 'choice' && Array.isArray(setting.choices)
  && setting.choices.length === 2 && setting.choices.includes('true') && setting.choices.includes('false');

const coerce = (setting, v) => {
  if (isYesNo(setting)) {
    if (typeof v === 'boolean') return v;
    const s = String(v ?? '').trim().toLowerCase();
    if (['true', 'yes', '1', 'on'].includes(s)) return true;
    if (['false', 'no', '0', 'off', ''].includes(s)) return false;
    throw new Error(`stripe: ${setting.key} is true or false, got "${v}"`);
  }
  if (setting.valueType === 'list') {
    return (Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  }
  return String(v ?? '').trim();
};

export const configPath = (dir = SEED_DIR) => path.join(dir, 'stripe.config.json');

/** The sign-in seed's answers, when it is installed beside this seed: { usersTable, userKeyField, emailField, adminRole, cookieName }. */
export function signInSettings(dir = SEED_DIR) {
  const mlDir = path.join(dir, '..', 'magic-links');
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(mlDir, f), 'utf8')); } catch { return null; } };
  const manifest = read('effortless-seed.json');
  if (!manifest) return null;
  const answers = read('magic-links.config.json') || {};
  const out = {};
  for (const r of manifest.replacements || []) {
    const v = r.key in answers && !unanswered(answers[r.key]) ? answers[r.key] : r.default;
    out[r.key] = String(v ?? '').trim();
  }
  return out;
}

function projectNameFrom(dir) {
  // The seed sits in <project>/server/stripe; the project's effortless.json is two folders up.
  for (const up of ['..', path.join('..', '..')]) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(dir, up, 'effortless.json'), 'utf8'));
      if (p.Name && p.Name !== 'stripe') return String(p.Name);
    } catch { /* not there */ }
  }
  return path.basename(path.resolve(dir, '..', '..')) || 'effortless-project';
}

/** The settings as the server and the scripts use them: defaults, then the file (and `answers`), then the sign-in seed for what is blank. */
export function loadConfig(dir = SEED_DIR, env = process.env, answers = {}) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(configPath(dir), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`stripe: ${configPath(dir)} is not valid JSON (${e.message})`);
  }
  file = { ...file, ...answers }; // answers not yet written (install.mjs --set)
  const unknown = Object.keys(file).filter((k) => !SETTINGS.some((s) => s.key === k));
  if (unknown.length) throw new Error(`stripe: unknown setting(s) in stripe.config.json: ${unknown.join(', ')} (every setting is declared in effortless-seed.json)`);

  const cfg = {};
  for (const s of SETTINGS) {
    const v = s.key in file && !unanswered(file[s.key]) ? file[s.key] : s.default;
    cfg[s.key] = coerce(s, v);
  }
  const ml = signInSettings(dir);
  cfg.signInSeed = !!ml;
  if (ml) {
    if (!cfg.peopleTable) cfg.peopleTable = ml.usersTable || '';
    if (!cfg.peopleKeyField && cfg.peopleTable === ml.usersTable) cfg.peopleKeyField = ml.userKeyField || '';
    if (!cfg.peopleEmailField && cfg.peopleTable === ml.usersTable) cfg.peopleEmailField = ml.emailField || '';
    if (!cfg.ownerRole) cfg.ownerRole = ml.adminRole || '';
  }
  if (!cfg.projectName) cfg.projectName = projectNameFrom(dir);
  cfg.currency = cfg.currency.toLowerCase();
  cfg.documents = cfg.documents.toLowerCase();
  validate(cfg);
  return cfg;
}

export function validate(cfg) {
  for (const k of NAME_SETTINGS) {
    if (cfg[k] && !RULEBOOK_NAME.test(cfg[k])) throw new Error(`stripe: ${k} must be a rulebook name (letters, digits, _), got "${cfg[k]}"`);
  }
  if (cfg.payTable && !cfg.payAmountField) throw new Error('stripe: payTable needs payAmountField (the field holding what is due)');
  if (!!cfg.productsTable !== !!cfg.pricesTable) throw new Error('stripe: productsTable and pricesTable go together (both set for a catalog, both blank for none)');
  if (cfg.peopleTable && !cfg.peopleKeyField) throw new Error('stripe: peopleTable needs peopleKeyField');
  if (!['receipts', 'invoices'].includes(cfg.documents)) throw new Error(`stripe: documents is receipts or invoices, got "${cfg.documents}"`);
  if (cfg.currency && !/^[a-z]{3}$/.test(cfg.currency)) throw new Error(`stripe: currency is three letters (usd, eur), got "${cfg.currency}"`);
  for (const k of ['successPath', 'cancelPath']) {
    if (!cfg[k].startsWith('/') || cfg[k].startsWith('//')) throw new Error(`stripe: ${k} is a path on the app's own address, starting with one /, got "${cfg[k]}"`);
  }
  if (cfg.ownerRole && !/^[A-Za-z0-9_.-]+$/.test(cfg.ownerRole)) throw new Error(`stripe: ownerRole "${cfg.ownerRole}" is not a plain role name`);
  if (!/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/.test(cfg.stripeVersion)) throw new Error(`stripe: stripeVersion looks like 2026-03-25.dahlia, got "${cfg.stripeVersion}"`);
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(cfg.projectName)) throw new Error(`stripe: projectName is letters, digits, _ . - (60 at most), got "${cfg.projectName}"`);
  if (cfg.editUrl && !/^https?:\/\//.test(cfg.editUrl)) throw new Error(`stripe: editUrl is a link (https://...), got "${cfg.editUrl}"`);
  for (const s of cfg.liveStages) if (s === 'dev') throw new Error('stripe: Dev never takes real money; take dev out of liveStages');
}

/** Write the project's answers back (the install script). Only declared settings; derived ones are left out. */
export function saveConfig(dir, cfg) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(configPath(dir), 'utf8')); } catch { /* new */ }
  const out = {};
  for (const s of SETTINGS) {
    if (!(s.key in cfg)) continue;
    const v = cfg[s.key];
    out[s.key] = s.valueType === 'list' ? v.join(',') : String(v);
  }
  fs.writeFileSync(configPath(dir), JSON.stringify({ ...file, ...out }, null, 2) + '\n');
}

/** The stage: STAGE unset or "dev" is Dev. NODE_ENV is NOT read: Dev's runner runs with NODE_ENV=production. */
export function stageOf(env = process.env) {
  const stage = String(env.STAGE || '').trim().toLowerCase();
  return stage || 'dev';
}
export const isDev = (env = process.env) => stageOf(env) === 'dev';

/**
 * The seeds the platform publishes this stage without (PW_SEEDS_WAITING, a comma-separated list of seed ids, set on
 * a published stage whose owner ticked "Not set up yet" on its Secrets card). Waiting wins over any key.
 */
export const seedsWaiting = (env = process.env) => String(env.PW_SEEDS_WAITING || '').split(',').map((s) => s.trim()).filter(Boolean);
export const isWaiting = (env = process.env) => seedsWaiting(env).includes(MANIFEST.seed.id);
