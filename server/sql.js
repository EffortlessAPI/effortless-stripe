// The seed's SQL for one project: the template in sql/ as a block for the rulebook's ERBCustomizations row
// "02b-customize-functions.sql". The install script writes it; the doctor compares it.
import fs from 'node:fs';
import path from 'node:path';
import { SEED_DIR } from './config.js';

export const BLOCK_START = '-- >>> effortless-stripe';
export const BLOCK_END = '-- <<< effortless-stripe';
// At the end of the row: the stripe schema needs nothing of the project's, and the project's SQL needs nothing of it.
export const ROWS = {
  functions: { name: '02b-customize-functions.sql', template: '02b-stripe.sql', at: 'end' },
};

const read = (file) => fs.readFileSync(path.join(SEED_DIR, 'sql', file), 'utf8');

/** The seed's block for one ERBCustomizations row, between its markers. */
export function block(kind) {
  const row = ROWS[kind];
  return `${BLOCK_START} (${row.name}; written by server/stripe/scripts/install.mjs: re-run it, never edit here)\n${read(row.template).trimEnd()}\n${BLOCK_END}`;
}

/** The row's SQL without the seed's block. */
export function withoutBlock(existing) {
  const text = existing || '';
  const start = text.indexOf(BLOCK_START);
  if (start < 0) return text;
  const end = text.indexOf(BLOCK_END, start);
  if (end < 0) throw new Error('stripe: the row has the seed\'s start marker but no end marker; fix it by hand');
  return (text.slice(0, start).trimEnd() + '\n' + text.slice(end + BLOCK_END.length).trimStart()).trim();
}

/** Put the seed's block into a row's SQL, at the start or the end, replacing the old one. */
export function withBlock(existing, newBlock, at = 'end') {
  const rest = withoutBlock(existing).trim();
  if (!rest) return `${newBlock}\n`;
  return at === 'start' ? `${newBlock}\n\n${rest}\n` : `${rest}\n\n${newBlock}\n`;
}

/** The block currently in a row's SQL, or null. */
export function currentBlock(existing) {
  const text = existing || '';
  const start = text.indexOf(BLOCK_START);
  if (start < 0) return null;
  const end = text.indexOf(BLOCK_END, start);
  return end < 0 ? null : text.slice(start, end + BLOCK_END.length);
}
