# effortless-stripe: plan

A seed that adds Stripe payments to an Effortless project. It is installed from my.effortlessapi.com with nobody
from Effortless involved: the project's own agent reads the project and the owner's Stripe account, asks the owner
what it cannot read, and builds it. First user: David Shadle's project. Sellable seed, price $0 for now.

Written 2026-12-11 from a design conversation with the owner. Sections marked **Decided** are the owner's
decisions; do not reopen them. Everything else is the plan and may be improved while building.

## Decided (owner, 2026-12-11)

- **The owner's own Stripe account, never ours.** We never hold his money. No Stripe Connect.
- **Keys go in the platform's stage Secrets, never the chat.** Test keys on Dev (and Beta), live keys on Production.
- **The rulebook wins.** Products and prices are authored in the rulebook and pushed to Stripe; a change made in
  Stripe's dashboard is put back by the next sync, and the person is told so.
- **A customer never meets "no such product".** Checked before anything goes live and again at checkout.
- **What a customer has paid for is decided by the app's own tables**, never by asking Stripe on each page.
- **Guest checkout is allowed by the seed; each app's owner decides** (a setting).
- **After setup the owner never needs Stripe's dashboard**, except to turn on things only Stripe can (live
  payments, tax registrations, payment methods). Refunds, payments, customers and subscriptions are in the app.
- **No question goes to Effortless staff.** Anything undecided is asked of the project's owner by the agent.
- **Sellable seed, price $0.** A `Products` row pointing at the seed (house-seed rule: rulebook only).
- **Platform pieces vs seed pieces: Claude's judgment** (below).

## What exists to learn from (read, never edit)

- **`threefold-conference-reservations/server/src/routes/stripe.routes.js`** is the shape: code in the project's own
  server, the amount read from a rulebook field (`Registrations.AmountToPay`) and never from the browser, the
  sign-in seed for who pays, hosted and embedded Checkout, saved cards, refunds (`refund.created`), receipts, and
  recording each payment once even when the return and the webhook arrive together. Its webhook already re-reads
  the Checkout session from Stripe. It has no pull feed and no catalog.
- **`effortlessapi-www/www-rulebook-server/src/services/billing/stripe-sync.js`**: one-way catalog sync, our row
  wins, prices are immutable (a change is a new Price, the old one archived, existing subscriptions keep theirs).
- **`.../billing/stripe-webhooks.js`**: events handled once (stored event id), Stripe re-read where order matters,
  news about rows we do not have is acknowledged with a 200 (a 500 makes Stripe retry for three days).
- **`.../billing/stripe-gateway.js`**: an emulated gateway for tests.
- **`effortless-magic-links/`** is the seed to copy the skeleton from (manifest, config, scripts, check-seed,
  INTEGRATE/UPGRADE/REMOVE, ui custom elements, tests against real Postgres). Read the
  `effortless-seed-authoring` skill before starting; its gotchas are paid for.

Take the rules and patterns, not the files: www's billing code is built on www's own tables.

## The design

### Two kinds of thing a project sells

1. **A row's amount** ("pay what this registration owes"): a table and a derived amount field in the rulebook.
   Checkout uses inline `price_data` with the amount read on the server. No catalog sync needed. This is Threefold.
2. **A catalog** (tickets, plans, memberships): products and prices in the rulebook, synced to Stripe, sold by
   `lookup_key`. One-off or recurring.

A project can use either or both. The agent works out which from the rulebook and asks only if unclear.

### Keys: two per stage

- `STRIPE_SECRET_KEY` (a restricted key `rk_...` is recommended and the setup screen says which permissions)
  and `STRIPE_PUBLISHABLE_KEY`. **No webhook secret** (see events below).
- Test or live is read from the prefix. A setting `liveStages` (default `production`) says which stages must have a
  live key; any other stage must have a test key. A wrong pair refuses to start, saying which stage and which key.
  It never falls back.
- `Stripe-Version` is pinned in the config, so a Stripe change of default API version cannot change the shapes.

### Events: one handler, two feeds

- **Pull:** the server reads `GET /v1/events` (kept 30 days by Stripe) from the last handled event, on start, every
  few minutes while awake, and when a buyer lands on the success page. Works in Dev with no platform change, and
  catches everything a webhook missed.
- **Push:** `POST /api/stripe/notify` is only a doorbell. The server takes the event id, fetches that event from
  Stripe with the secret key, and handles the fetched copy. The body is never trusted, so no signing secret is
  needed. The app registers its own webhook endpoint through the API on start (`webhook_endpoints`, found by URL,
  idempotent) using the stage's public address (platform piece 3).
- Each event id is handled once (`stripe.events` ledger). Unknown objects get a 200. The cursor and ledger live
  in a `stripe` schema no request role is granted (seed rule 4/5).
- *(Changed while building.)* An event's data is rendered in the API version current when the event was made,
  not the pinned one, so the handler re-reads each object (session, refund, invoice, subscription) from Stripe and
  works from that copy. The ledger is written after the work, so failed work is tried again; two paths at once
  still write one row because every row's id is Stripe's. The ledger belongs to the payments table: when a Dev
  rebuild makes that table anew (empty), the ledger and cursor start over and the feed reads the last 30 days again.
- The success page also confirms by fetching the Checkout session (as Threefold does), so the buyer sees "paid"
  at once whatever the feeds are doing.

### The catalog sync (the rulebook wins)

- Product ids are ours (Stripe accepts a given id). *(Changed while building:* `ef_<project>_<stage>_<rulebook id>`
  and lookup key `<project>.<stage>.<price id>`, not one id for test and live. Dev and Beta share Stripe's test
  account and their rulebooks can differ: one id would have each server start set the other's catalog back and
  make a new Price every time. The project in the id also keeps two projects on one account apart.)
- A catalog price with no currency takes the `currency` setting, else the account's default.
- Each price carries `lookup_key` = the rulebook's price id (scoped as above). A changed amount, currency or interval makes a new
  Price that takes the lookup key over (`transfer_lookup_key`), and the old one is archived. Subscriptions keep
  the price they started on.
- Everything synced carries metadata `managed_by=effortless`, `effortless_project=<id>`,
  `edit_in=<link to the project's rulebook>`, so anyone looking in the dashboard sees where to change it.
- Only objects tagged ours are ever changed or archived. The owner's other Stripe products are left alone.
- Each sync writes a report in words ("Gold's price was changed in Stripe; set back to $49"), shown on the
  owner page and returned to the agent.
- **When it runs:** on server start, before the server listens. On a published stage a failed sync refuses to
  start, so the publish's rehearsal fails before anything goes live (existing machinery, nothing new). In Dev it
  starts and shows the failure on the setup screen instead.
- **At checkout:** the price is looked up by `lookup_key` and created if missing (idempotent). Belt and braces.

### The Stripe account check (what the agent tells the owner)

Read with the stage's key (`scripts/doctor.mjs`, the setup screen, and the agent):

- `GET /v1/account`: country, default currency, `charges_enabled`, `details_submitted` (live payments ready?).
- `GET /v1/tax/settings` and `/v1/tax/registrations`: Stripe Tax set up, and where.
- Payment method configurations: which methods are on.
- The customer portal configuration (the seed creates its own if none fits).
- A probe of every call the seed makes, so a restricted key's missing permission is named. *(As built:* reads
  are made for real with `limit=1`; a write is probed with a call that cannot change anything, an update of an
  object that does not exist or a create without its required fields, where 403 means the permission is
  missing. Stripe documents 403 for a restricted key without permission. Open risk: whether Stripe checks the
  permission before validating the body is not documented; check it once against a real restricted key (step 10).
  `GET /v1/account` without an id is no longer in Stripe's reference but is what Threefold-era code uses; also
  confirm in step 10.)

**Billing (subscriptions) and Invoicing have no on/off switch:** they work on any account at a per-use fee. The
agent never says "not activated"; it says what it costs ("subscriptions add about 0.7% on top of card fees").
Check the current fees and the API names against Stripe's docs when building; do not hardcode a fee without a
source and a date. *(Done 2026-12-11, US: card 2.9% + 30c, Billing 0.7%, Invoicing Starter 0.4% per paid
invoice, Tax 0.5% per transaction where registered; `server/fees.js` keeps each with its page and the date.)*

What is refused or warned, each in one sentence to the owner:
- Tax wanted, no registration: warned, checkout runs without tax until one exists.
- Invoices wanted: explained (Invoicing fee), then built as asked.
- Production key not live-ready (`charges_enabled` false): the publish to Production refuses (requiresBeforePublish).

### The agent's flow (INTEGRATE.md)

Each step ends "Works when: ...".

1. Run the doctor. No keys yet: tell the owner exactly where to put them (Settings > Secrets, which stage, which
   key from which Stripe page), then wait. Never ask for a key in the chat.
2. Read the account check and the rulebook. Propose what looks sellable (rows with an amount, tables that look
   like products or plans).
3. Ask the owner, in one short message, only what is still open:
   - what is sold (confirm the proposal), one-off, recurring or both
   - guest checkout allowed?
   - collect tax? (says what it costs and whether he is registered)
   - receipts or invoices?
   - after a payment: unlock something, an email, both
4. Say what Stripe will charge for those choices and anything missing on his side.
5. Install (dry run, say what it adds to the rulebook, then `--write`), rebuild, run the sync in Dev.
6. Pay once with a test card in Dev and show the recorded payment. Works when: a row in Payments and the owner
   page shows it.

### Tables (rulebook fragments, added only when nothing in the project maps)

Mapped by settings like magic-links does with people. Names proven with the real transpiler, not guessed.

- `Products` / `ProductPrices` (catalog: title, description, active; amount, currency, interval, active). Added
  only when the project sells from a catalog and has no such tables.
- `Payments`, `Refunds`, `Subscriptions` (what Stripe reported; `data: []`, sync tables: INTEGRATE.md says not to
  use the editor's "Save changes" with them). A refund is its own row, never a negative payment (Threefold's lesson).
- The buyer's Stripe customer id on the people table (from the sign-in seed's mapping), or on a guest row.
- `stripe.events`, the event cursor, and nothing secret, in the seed's own schema (ERBCustomizations SQL).

### Server and UI

- `server/index.js`: one `app.use` in the project's `server/src/server.js`. Routes under `/api/stripe/`:
  status, checkout (hosted and embedded), confirm, pay with a saved card, remove card, receipt, refund (owner),
  portal session, notify. *(Changed while building.)* The notify route needs no place ahead of `express.json()`:
  the body is only a doorbell (its `id` is read whether or not express parsed it) and no signature is checked.
- Stripe's return address (success/cancel URLs) is `PW_PUBLIC_URL`, else the request's Host, never Origin.
- When the sign-in seed is installed: *(changed while building)* all of `/api/stripe` goes in its `publicPaths`
  and the seed reads the session itself (`signIn.readSession`), so it can serve guests and signed-in buyers on
  the same routes and still refuse what needs a person or the owner; the owner role is its admin role. Without
  it: guest checkout only, and the owner page opens in Dev only, or through `isOwner(req)`, the project's own
  protection (a published stage never falls back to an open owner page).
- `ui/stripe-ui.js`: plain custom elements. A pay button, the embedded checkout, the owner page (payments,
  refunds, customers, subscriptions, sync report, account check). Disputes: shown and linked to that dispute in
  Stripe (evidence is not built in this version). *(As built:* also `<stripe-catalog>`, `<stripe-return>` for the
  success page and `<stripe-portal>`; the pay button reads what its row owes now from `GET /api/stripe/row/:id`.
  Stripe.js is loaded from `js.stripe.com/<release train>/stripe.js`, the train of the pinned `stripeVersion`
  (`dahlia`), so the embedded form and the API speak the same version. Disputes are read from Stripe, only those of
  this app's payments, and need the key's "Disputes: Read" (a warning, not a refusal, when missing).)

### Settings (replacements, each with a default)

`payTable`, `payAmountField`, `productsTable`, `pricesTable`, `peopleTable` (defaults from the sign-in seed),
`guestCheckout` (default `false`), `collectTax` (`false`), `documents` (`receipts` | `invoices`, default
`receipts`), `currency` (default: the account's), `liveStages` (`production`), `savedCards` (`true`),
`successPath`, `cancelPath`, `ownerRole`, `stripeVersion`.

## Platform pieces (generic: every seed that needs keys or webhooks gets them)

Rule: fix the platform, one implementation of each piece. Each piece ships with its test. Server before site.

### P1. A seed declares the stage secrets it needs

- Manifest: `platform.secrets: [{ name, pattern: { live: "^(sk|rk)_live_", test: "^(sk|rk)_test_" }, says }]`,
  with the seed's `liveStages` deciding which pattern a stage needs.
- www: Settings > Secrets and each stage's Secrets tile list the names a seed wants, with where to find each
  (`says`). `PUT .../secrets/:name` refuses a value that does not match the stage's pattern, in words.
- The publish refuses while a wanted secret is missing (`secret_missing`, never sent to the agent: only a person
  can type a key; `failure-words.js` `agentCanFix` false).
- Files: `www-rulebook-server/src/services/stages/secrets.js`, `stages/publish.js`, `failure-words.js`,
  `www-rulebook/src/pages/efx/EfxStageSecrets.tsx`. Tests next to the existing secrets tests. The seed manifest
  is already kept whole (`SeedRepositories.ManifestJson`), so no column.
- The Loops agent's `list_secrets` shows which wanted names are missing per stage.

### P2. A seed declares public paths

- Manifest: `platform.publicPaths: ["/api/stripe/notify"]`.
- Runtime: the access-code gate (`effortless-app-runtime/src/access.js`) lets these paths through. The stage
  gets them as `PW_PUBLIC_PATHS` from the same place it gets `PW_ACCESS_CODE` (`signIn.stageEnv`). Exact prefix
  match, no wildcards. Test in `test/access-token.test.js`. The runtime image deploys by `deploy-runtime.yaml`.
- Loops gateway (`server/src/services/hosted/gateway.ts`): today a request with no cookie gets 403 "Open this
  preview from Loops", and an asleep runner a 503 page. For a public path: no cookie needed, and while the
  runner wakes the gateway holds the request (up to ~10 s) instead of the 503 page. Find where
  `signsInWithEffortless` learns about the project and extend that source; do not add a second one.
- The Loops change reaches no engine until the `loops-runner` and `project-workload` images are rebuilt
  (`workload-image/build-and-push.sh`): a production action, owner's yes.
- Why it matters now: a new Production starts behind an access code (when the project has no sign-in seed), and
  Stripe's POST gets a 401. Projects with the sign-in seed (Threefold) are not gated by the platform.

*(As built, step 8: the manifest declares `platform.secrets` (both keys, live and test patterns),
`platform.liveStages: ["production"]` and `platform.publicPaths: ["/api/stripe/notify"]`. Known limit: the platform
reads `liveStages` from the manifest, the server from the project's `liveStages` setting; a project that makes Beta
live would have Beta's Secrets page ask for a test key. The setting's description says to keep it at production.
On a stage behind the access code without the sign-in seed, the account check warns when `PW_PUBLIC_PATHS` is
missing or leaves out the doorbell: payments still arrive through the feed.)*

### P3. A stage knows its own public address

- Every process gets `PW_PUBLIC_URL`: a stage's primary address (its custom domain once live, else its own
  address), Dev's Loops app address. Set in `packages/project-run/project-run.mjs` (the one place that says what
  each process is told), both modes; add it to the parity fixtures. Regenerate copies with
  `node packages/project-run/sync.mjs`.
- Any seed that registers a callback with a third party uses it.

## Work order

1. **Skeleton** from effortless-magic-links: `effortless.json` (empty ProjectTranspilers), package.json (no runtime
   dependencies), `scripts/check-seed.mjs` (the same file as every seed), test harness (throwaway Postgres, a
   stand-in Stripe server returning real shapes, paginated lists, errors).
2. **Pay for a row**, literal values first: checkout, confirm, pull feed, notify (refetch), refunds, receipts,
   saved cards. Generalized from Threefold. Tests incl. a mutation check on the once-only payment record.
3. **Catalog**: sync, lookup keys, metadata, the report, start-time check, checkout-time ensure. Subscriptions,
   portal, invoices option, tax option.
4. **Account check**: doctor, setup screen, the fee words with sources.
5. **Agent flow**: INTEGRATE / UPGRADE / REMOVE, install.mjs (dry run then --write), the fragments proven with
   the real transpiler.
6. **UI**: pay button, embedded checkout, owner page.
7. **Platform P1 to P3** (can run in parallel with 2 to 6): effortlessapi-www and Loops, each committed and pushed
   on its own; the runtime and workload images per their rules.
8. **Manifest and tokens** last (authoring rule 1), then the four verifications, and both seeds together
   (magic-links plus stripe).
9. **Publish**: `EffortlessAPI/effortless-stripe` public repo (owner's yes before creating it), register in
   www's rulebook (`node scripts/register-seed.js`), the `$0` Products row, registration on PRODUCTION (owner's
   yes for that exact action), Status `available`.
10. **Proof**: a fresh project, the seed added from the site, its agent installs it, a test-card payment in Dev,
    publish to Beta, a Stripe test event reaches Beta's notify path, the owner page shows all of it.

Later, not this work: Threefold moving onto the seed (through its own agent, UPGRADE.md), dispute evidence in the
app, Stripe Connect for marketplaces.
