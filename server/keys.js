// The stage's two Stripe keys, and whether they are the right ones for this stage.
//
//   STRIPE_SECRET_KEY        sk_... or (recommended) a restricted key rk_...; never reaches the browser or a log
//   STRIPE_PUBLISHABLE_KEY   pk_...; only opens Stripe's form in the app's page
//
// Test or live is read from the prefix. A stage in liveStages (default: production) must have live keys;
// every other stage, Dev included, test keys. A wrong key or a mismatched pair is refused with the stage and
// the key named; nothing falls back to another key.
import { stageOf } from './config.js';

const SECRET = /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/;
const PUBLISHABLE = /^pk_(test|live)_[A-Za-z0-9]+$/;

export const modeOfKey = (k) => (/^(sk|rk|pk)_live_/.test(k || '') ? 'live' : /^(sk|rk|pk)_test_/.test(k || '') ? 'test' : null);

/** What the stage has, and what is wrong with it. `problems` are sentences for the owner; empty when the pair is right. */
export function readKeys(cfg, env = process.env) {
  const stage = stageOf(env);
  const want = cfg.liveStages.includes(stage) ? 'live' : 'test';
  const secret = String(env.STRIPE_SECRET_KEY || '').trim();
  const publishable = String(env.STRIPE_PUBLISHABLE_KEY || '').trim();
  const problems = [];
  const where = `the ${stage === 'dev' ? 'Dev' : stage} stage's Secrets`;
  const page = want === 'live' ? 'https://dashboard.stripe.com/apikeys' : 'https://dashboard.stripe.com/test/apikeys';
  if (!secret) problems.push(`STRIPE_SECRET_KEY is missing: put the ${want} secret key (a restricted key rk_${want}_... is best) from ${page} in ${where}.`);
  else if (!SECRET.test(secret)) problems.push(`STRIPE_SECRET_KEY in ${where} is not a Stripe secret key (sk_${want}_... or rk_${want}_...).`);
  else if (modeOfKey(secret) !== want) problems.push(`STRIPE_SECRET_KEY in ${where} is a ${modeOfKey(secret)} key; ${stage} needs a ${want} key (${want === 'live' ? `${stage} takes real money` : `only ${cfg.liveStages.join(', ')} take real money`}).`);
  if (!publishable) problems.push(`STRIPE_PUBLISHABLE_KEY is missing: put the ${want} publishable key (pk_${want}_...) from ${page} in ${where}.`);
  else if (!PUBLISHABLE.test(publishable)) problems.push(`STRIPE_PUBLISHABLE_KEY in ${where} is not a Stripe publishable key (pk_${want}_...).`);
  else if (modeOfKey(publishable) !== want) problems.push(`STRIPE_PUBLISHABLE_KEY in ${where} is a ${modeOfKey(publishable)} key; ${stage} needs a ${want} key.`);
  return {
    stage, want, secret: problems.some((p) => p.startsWith('STRIPE_SECRET_KEY')) ? null : secret,
    publishable: problems.length ? null : publishable,
    live: want === 'live', restricted: secret.startsWith('rk_'), problems,
    present: { secret: !!secret, publishable: !!publishable },
  };
}

/** The secret key with everything but its kind and last four hidden, for the setup screen. */
export const masked = (k) => (k ? `${k.slice(0, 8)}...${k.slice(-4)}` : null);
