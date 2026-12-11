// Rulebook names -> the names Postgres holds. The mapping in magic-links.config.json is in
// RULEBOOK names (AppUsers, EmailAddress); the SQL this seed writes needs the physical ones.
//
// snake() MUST stay byte-identical to `snake` in rulebook-to-node-postgres-api's db.js, which
// itself mirrors SnakeCase() in rulebook-to-postgres. That tool creates the tables; a guess that
// differs is a 42P01 "relation does not exist" at sign-in, not a build error.
export const snake = (s) =>
  s
    .replace(/([A-Z]+s)([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+?)([A-Z](?!s$|s(?=[A-Z]))[a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .toLowerCase()
    .replace(/^_+|_+$/g, '');

