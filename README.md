# Payments with Stripe (`effortless-stripe`)

An Effortless **add-in seed**, free, mounted at `server/stripe/` inside a project's own server. Add it and the
app takes card payments: for what a row owes ("pay what this registration owes"), or from a catalog of products
and prices kept in the rulebook. Every payment Stripe reports becomes a row of the project's own `Payments`
table, once.

| | Dev (`STAGE` unset or `dev`) | A published stage (any other `STAGE`) |
|---|---|---|
| Keys | Test keys (`sk_test_`/`rk_test_`, `pk_test_`) in Dev's Secrets | Test keys on Beta, live keys on Production (`liveStages`) |
| Payments recorded by | The pull feed (Stripe's event list, from where it left off) | The pull feed and Stripe's webhook, which the server registers itself |
| A key, account or catalog that cannot work | Starts, and says why on the owner page | Refuses to start, naming the stage and the fix |
| Owner page | Anyone (without the sign-in seed) | The sign-in seed's admins, or the project's own `isOwner` |

## How it works

1. **The amount is the server's.** Checkout reads what is due from the row (the rulebook's derived field, as the
   buyer may see it under row-level security) and never takes an amount from the browser. A catalog price is
   bought by its id and looked up at Stripe by its lookup key.
2. **Stripe's page takes the card.** Embedded in the app's page (Stripe.js of the pinned API version) or Stripe's
   own hosted page. The card never touches the app.
3. **Events, two feeds, one handler.** The server reads Stripe's event list from a cursor kept in the database (on
   start, every few minutes, and when a buyer comes back), and Stripe rings `POST /api/stripe/notify`, which is
   only a doorbell: the event is read back from Stripe with the secret key, so there is no signing secret. Every
   object is read again in the pinned API version, and every record's id is Stripe's, so two feeds at once still
   write one row.
4. **The rulebook wins.** Products and prices are synced to Stripe on start, carrying metadata that says where to
   change them; a change made in Stripe is set back, in words, on the owner page.

## What you get

- `<stripe-pay row="r1">`, `<stripe-catalog>`, `<stripe-return>`, `<stripe-portal>`, `<stripe-card>` and `<stripe-owner>`
  (`ui/stripe-ui.js`): plain custom elements, no build.
- Saved cards for signed-in buyers: kept from any payment or purchase, used in one click for a row or a catalog
  purchase (a purchase asks to confirm; 3-D Secure falls back to the form), and seen, changed or forgotten with
  `<stripe-card>` on an account page. Refunds from
  the owner page as rows of their own, receipts or Stripe invoices, Stripe Tax, subscriptions with the customer
  portal.
- The owner page (`/api/stripe/setup`): the account check in words, what Stripe charges for the owner's choices
  (each with its Stripe page and the date it was read), the keys masked, payments, refunds, subscriptions,
  customers, disputes linked to Stripe, the catalog's sync report, the feed and the doorbell.
- `scripts/candidates.mjs` (what looks sellable), `scripts/install.mjs` (writes the rulebook, dry run first),
  `scripts/doctor.mjs` (what is wired, each line with its fix).

## It maps onto the project's own tables

The table paid for and its amount, the people (from the sign-in seed when it is installed) and a catalog the
project already has are mapped by settings. The seed adds `Payments` and `Refunds` (and `Subscriptions` for
recurring prices), and `Products` / `ProductPrices` only when the project sells from a catalog and has none.
Those three are **sync tables**: what Stripe reported, `data: []` in the rulebook. Do not use the editor's
"Save changes" with them.

## Settings

Every setting is declared once, in `effortless-seed.json`; this table is printed from it
(`node scripts/settings-table.mjs`). `stripe.config.json` holds the project's answers, public values only.
Names are **rulebook** names (PascalCase); the seed works out what Postgres calls them.

| Setting | Default | Example | When | A change reaches | What it means |
|---|---|---|---|---|---|
| `projectName` | (blank) | `threefold-conference-reservations` | install | the server: restart it | Written on everything the seed makes at Stripe (metadata effortless_project), so one Stripe account can serve several projects and each leaves the others' alone. Blank: the Name in the project's effortless.json. |
| `payTable` | (blank) | `Registrations` | install | the SQL rows: re-run install.mjs, rebuild | The rulebook table whose rows are paid for by an amount ("pay what this registration owes"). Blank when the project sells only from a catalog. |
| `payAmountField` | (blank) | `AmountToPay` | install | the SQL rows: re-run install.mjs, rebuild | The field on the table paid for holding what is due now, in the currency's major unit (dollars, not cents). Usually calculated. Read on the server at checkout, never sent by the browser. Nothing is charged when it is empty or 0. |
| `payDescriptionField` | `Name` | `Title` | any time | the server: restart it | The field on the table paid for shown on Stripe's payment page and on the receipt. |
| `productsTable` | (blank) | `Products` | install | the SQL rows: re-run install.mjs, rebuild | The rulebook table of things sold from a catalog (Title, Description, IsActive). Synced to Stripe: the rulebook wins. Blank when nothing is sold from a catalog. The install adds Products only when the project has no such table. |
| `pricesTable` | (blank) | `ProductPrices` | install | the SQL rows: re-run install.mjs, rebuild | The rulebook table of prices (Product, Amount, Currency, Interval, IsActive): one-off when Interval is blank, recurring when it is day, week, month or year. Each row is sold by its id. Blank with productsTable. |
| `peopleTable` | (blank) | `Participants` | install | the SQL rows: re-run install.mjs, rebuild | Where a signed-in buyer's Stripe customer and saved card are kept (fields StripeCustomerId, StripePaymentMethodId, PaymentMethodLabel, added by the install). Blank: the sign-in seed's table of people (usersTable in ../magic-links/magic-links.config.json). |
| `peopleKeyField` | (blank) | `ParticipantId` | install | the SQL rows: re-run install.mjs, rebuild | The field that identifies a person, matching the session's sub. Blank: the sign-in seed's userKeyField. |
| `peopleEmailField` | (blank) | `Email` | install | the SQL rows: re-run install.mjs, rebuild | The person's email, given to Stripe for receipts. Blank: the sign-in seed's emailField. |
| `paymentsTable` | `Payments` | `StripePayments` | install | the SQL rows: re-run install.mjs, rebuild | The seed's table of payments Stripe reported, one row each, written by the server only. Another name when the project already has a Payments table of its own. |
| `refundsTable` | `Refunds` | `StripeRefunds` | install | the SQL rows: re-run install.mjs, rebuild | The seed's table of refunds, one row each, linked to the payment it gives back. A refund is never a negative payment. |
| `subscriptionsTable` | `Subscriptions` | `StripeSubscriptions` | install | the SQL rows: re-run install.mjs, rebuild | The seed's table of subscriptions (recurring prices), kept as Stripe reports them. Added only when the catalog has a recurring price. |
| `guestCheckout` | `false` | `true` | any time | the server: restart it | true: someone not signed in may pay (Stripe asks their email). false: paying needs a signed-in person. The app's owner decides. |
| `collectTax` | `false` | `true` | any time | the server: restart it | true: Stripe Tax works out and adds the tax at checkout (Stripe charges for it, and it needs a tax registration in Stripe to charge any). |
| `documents` | `receipts` | `invoices` | any time | the server: restart it | receipts: Stripe's receipt for each payment. invoices: a numbered invoice (PDF) for each one-off payment too (Stripe Invoicing, which Stripe charges for). Subscriptions always have invoices. |
| `currency` | (blank) | `usd` | any time | the server: restart it | The currency of the amount paid for a row, three letters. Blank: the Stripe account's default currency. A catalog price carries its own. |
| `liveStages` | `production` | `production` | any time | the server: restart it | The stages that must have live keys (sk_live_ or rk_live_). Every other stage, Dev included, must have test keys. A wrong key refuses to start; it never falls back. The platform's Secrets page and publish check read the manifest's platform.liveStages (production) instead: a stage added here is checked for a test key there, so keep this at production unless support says otherwise. |
| `savedCards` | `true` | `false` | any time | the server: restart it | true: a signed-in buyer may save their card on Stripe's page and pay later in one click. Needs a table of people. |
| `successPath` | `/` | `/#/paid` | any time | the server: restart it | Where Stripe's hosted page sends the buyer after paying, on the app's own address. The seed adds ?stripe_session=... for the app to confirm. |
| `cancelPath` | `/` | `/#/cart` | any time | the server: restart it | Where Stripe's hosted page sends someone who does not pay. |
| `ownerRole` | (blank) | `office` | any time | the server: restart it | The role that sees the owner page and refunds. Blank: the sign-in seed's adminRole. Without the sign-in seed the owner page opens in Dev only. |
| `brandName` | (blank) | `Threefold Educational Foundation` | any time | the server: restart it | The business name on Stripe's payment page. Blank: the Stripe account's own. |
| `editUrl` | (blank) | `https://my.effortlessapi.com/projects/acme` | any time | the server: restart it | A link written on every product and price the seed makes at Stripe (metadata edit_in), so anyone looking in Stripe's dashboard knows the rulebook is where to change them. |
| `stripeVersion` | `2026-03-25.dahlia` | `2026-03-25.dahlia` | any time | the server: restart it | Sent on every call (Stripe-Version), so Stripe changing an account's default version cannot change what the seed reads. Change it only with a seed release that was tested against it. |

## Using it

```bash
effortless cloneSeed effortlessapi/effortless-stripe server/stripe
# then follow server/stripe/INTEGRATE.md
```

The keys go in each stage's Secrets (Settings > Secrets on effortlessapi.com), typed by the owner:
`STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY`. Never in a chat, a file or the rulebook.

### Publishing before you have the keys

On the stage's Secrets card, tick "Not set up yet" for this seed. The stage
publishes, the app runs with payments off (every pay button says "Payments are not set up yet." and nothing is
charged or asked of Stripe), and the rest of the app works as usual. When you have the keys, type them in the stage's
Secrets and publish again: payments are on.

## The rules it keeps

- **No key in a file.** Keys are the stage's Secrets; the config holds public answers; logs and the owner page
  show a key masked (`sk_test_...WXYZ`).
- **Test or live is the key's prefix, checked per stage.** A wrong one refuses to start, never falls back.
- **`Stripe-Version` is pinned** (`stripeVersion`), so a change of the account's default cannot change the
  shapes the seed reads.
- **Once only.** A payment's id is `pay-<PaymentIntent>`, a refund's and a subscription's are Stripe's; inserts
  are `ON CONFLICT DO NOTHING`. The events ledger (`stripe.events`) is written after the work, so failed work is
  tried again.
- **Only what is ours.** Everything the seed makes at Stripe carries `managed_by=effortless` and the project and
  stage; an event or object of another app on the same account is left alone.
- **The seed's bookkeeping is in its own schema** (`stripe`), reached only through functions that refuse a request
  role; nothing secret is stored there.
- **Zero runtime dependencies.** One `app.use` in the project's `server/src/server.js`.

## Tests

```bash
npm install
npm test     # needs Postgres: STRIPE_TEST_PG, default postgres://postgres@localhost:5432/postgres
```

Against real Postgres, a stand-in Stripe that answers in Stripe's shapes (lists, errors, restricted keys,
idempotency), and the real output of `rulebook-to-postgres` (`test/fixtures/transpiled`).
