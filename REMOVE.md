# Taking Stripe payments out of a project (for the engine)

Taking it out stops the app taking payments at its next publish. What was paid stays in Stripe and, unless the owner
says otherwise, in the project's tables. Subscriptions keep charging in Stripe until they are cancelled there. Say
both to the owner in those words and get a yes first.

## 1. The app and the server

Remove the pay buttons and the `/api/stripe` calls from the app, and the `stripePayments(...)`, `app.use(payments.middleware)`
and `payments.start()` lines from `server/src/server.js`. With the sign-in seed: take `/api/stripe` out of its
open paths (`node server/magic-links/scripts/install.mjs --set publicPaths=<the rest> --write`).

Works when: the app opens with no pay button and the server starts.

## 2. The rulebook

Delete the seed's block (from `-- >>> effortless-stripe` to `-- <<< effortless-stripe`) in the `ERBCustomizations`
row `02b-customize-functions.sql`; delete the row if it is empty after that. Ask before deleting `Payments`,
`Refunds`, `Subscriptions`, `Products`, `ProductPrices`, the people table's Stripe fields, or a worked-out amount
that subtracts payments: they may be the project's record of what was paid.

Works when: no `ERBCustomizations` row contains `effortless-stripe`.

## 3. Stripe

The server registered a webhook endpoint per stage (metadata `managed_by=effortless`): delete it in Stripe
(Developers > Webhooks) or it keeps ringing an address that no longer answers. Products and prices the seed made
carry the same metadata; archive them if nothing is sold any more. Cancel the subscriptions the owner wants
stopped. The keys in each stage's Secrets can go, and be rolled in Stripe.

Works when: Stripe's Webhooks page lists no endpoint for the project, and the owner has said what happens to the
products and subscriptions.

## 4. The database and the folder

The `stripe` schema (the events handled, the feed's place) stays in each database until it is dropped: add
`DROP SCHEMA IF EXISTS stripe CASCADE;` once to the project's `02b-customize-functions.sql` row, rebuild Dev and
publish each stage, then take it out again. Then `rm -rf server/stripe`.

Works when: on each stage `SELECT count(*) FROM pg_namespace WHERE nspname = 'stripe'` is 0, and the project
builds and its server starts.
