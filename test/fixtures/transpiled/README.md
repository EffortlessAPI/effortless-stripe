# The real transpiler's output

`effortless-rulebook.json` is a small project (Participants pay what their Registration owes; a catalog with a
monthly and a one-off price) after `scripts/install.mjs --write` put the seed in it (`stripe.config.json` is the
config it wrote). The `.sql` files are what `rulebook-to-postgres` v2026.12.04.0140 made of it, unchanged.
`test/transpiled.test.mjs` runs them the way Dev does (a superuser, the files in order, foreign keys enforced)
and the way a published stage does (`update-effortless-schema.sql` as a NOCREATEROLE owner, the server as an app
role held to what it is granted), then pays, subscribes and refunds through the seed against each.

To make them again after a change to the seed's tables or SQL (the test says when: the install would change the
rulebook here), from a scratch folder holding `effortless-rulebook/` and `postgres/`:

    node <seed>/scripts/install.mjs --rulebook effortless-rulebook/effortless-rulebook.json --write
    cd postgres && effortless rulebook-to-postgres -i ../effortless-rulebook/effortless-rulebook.json

and copy the rulebook, `0*.sql`, `99-fk-constraints.sql` and `update-effortless-schema.sql` here.
