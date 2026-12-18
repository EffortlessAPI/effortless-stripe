# Integrating Stripe payments (for the engine: the agent working in the project)

You are in a project with `effortless-rulebook/`, its own `server/` (Express, from the Loops template:
`server/src/server.js`) and an app in `app/`. The seed is in `server/stripe/`. Do the steps in order; each ends
with how to know it worked. Every command runs from the project root.

**No `server/src/server.js` yet?** The project runs on the rulebook's API alone. Adding this seed is the owner's yes
to the project's own server, which holds the keys: add it (`mcp__rulebook__add_server` in the Build Engine, or
Settings > Effortless setup, "Add the project's server"), say in one sentence that you did and why, and go on. Do not
ask whether you may.

**What to ask the owner, and only this:** the open questions of step 3, in one message. Everything else you work
out. **What the owner already said is answered:** if their message names what is sold, whether buyers sign in, tax
or receipts, do not ask it again, and never offer a choice that contradicts it (they said "both", do not ask "which
one"; they said "signed in", do not recommend guest checkout). Say what each rulebook change adds before you write it.

**Keys are never in the chat.** The owner puts them in the stage's Secrets (Settings > Secrets on
effortlessapi.com). If someone pastes a key into the chat anyway, do not repeat it, do not write it to a file, and
tell them to roll it in Stripe (Developers > API keys) and put the new one in Secrets.

## 1. Run the doctor, and get the keys where they belong

```bash
node server/stripe/scripts/doctor.mjs
```

Most lines are FIX at first; that is expected. Read the `keys` line. With no key yet, tell the owner, in these
words or close to them:

> Put two keys from Stripe in Dev's Secrets (Settings > Secrets): `STRIPE_SECRET_KEY` and
> `STRIPE_PUBLISHABLE_KEY`, both from https://dashboard.stripe.com/test/apikeys (test keys: `sk_test_...` or a
> restricted `rk_test_...`, and `pk_test_...`). Production needs the live ones (`sk_live_`/`rk_live_`,
> `pk_live_`) in Production's Secrets when you publish there. A restricted key is safer; the owner page says which
> permissions it needs.

Then wait. Do not go on to step 5 without them (steps 2 to 4 need no keys).

Works when: the doctor's `keys` line is `ok` and an `account` line appears (the Stripe account check).

## 2. Find what is sold

```bash
node server/stripe/scripts/candidates.mjs
```

It lists, each with why:

- **rows**: tables with an amount the app could take payment for ("pay what this registration owes"). A worked-out
  amount (`AmountToPay`) is first.
- **catalog**: tables that look like products or plans, and whether their prices are in a table of their own.
- **people**: the sign-in seed's table of people when it is installed, else the tables with an email.
- **clashes**: tables of the project's own named `Payments`, `Refunds` or `Subscriptions`; the seed's then take
  other names (`--set paymentsTable=StripePayments`).
- **doubts**: what to ask.

Make a proposal in one or two sentences: "People pay what a registration owes (`Registrations.AmountToPay`),
signed in as a participant" and/or "Products and plans sold from a catalog (`Products`, `ProductPrices`)".

Works when: you can name the pay table and its amount field, or the catalog tables (or that the seed adds them),
and the people table (or that every buyer is a guest).

## 3. Ask the owner, in one message, only what is still open

Leave out what the rulebook or the earlier conversation already answered. The questions:

- what is sold (confirm the proposal from step 2); one-off, recurring, or both. Rows to pay for and a catalog can
  BOTH be sold: let the owner pick more than one;
- may someone pay without signing in (guest checkout)?
- collect tax? (say what it costs and whether the account is registered: the `account` line of the doctor);
- receipts (Stripe's, free) or invoices (Stripe Invoicing, a fee per paid invoice)?
- after a payment: unlock something in the app, an email, both, or nothing more.

Works when: every question above is answered or was already answered.

## 4. Say what Stripe will charge, and what is missing on their side

The doctor's `account` line (and the owner page, `/api/stripe/setup`, once the server runs) carries the fees for
the choices, each with its Stripe page and the date it was checked. Say them in words, for example: "Stripe takes
2.9% + 30c a card payment; subscriptions add 0.7%; invoices 0.4% each." Never say a feature is "not activated":
Billing and Invoicing have no switch, they cost a fee per use. Say what the account check refused or warned, each in
its one sentence (no tax registration yet, a live key without charges enabled, a restricted key without a
permission).

Works when: the owner has heard the fees and every warning, and said go.

## 5. Write the mapping into the rulebook, and wire the server

Dry run first, with what steps 2 and 3 settled:

```bash
node server/stripe/scripts/install.mjs --set payTable=Registrations --set payAmountField=AmountToPay \
     --set guestCheckout=false --set collectTax=false --set documents=receipts
```

For a catalog: `--add-catalog` adds `Products` and `ProductPrices` when the project has none (or map its own:
`--set productsTable=Plans --set pricesTable=PlanPrices`); `--product "gold|Gold membership"` and
`--price "gold-monthly|gold|49|usd|month"` add rows to sell. `--subscriptions` adds the `Subscriptions` table
(recurring prices need it). With the sign-in seed installed, its people table is used without a `--set`.

It prints every change, one line each. Tell the owner what it adds to their rulebook (`Payments` and `Refunds`:
what Stripe reported; the people table's Stripe fields; the `ERBCustomizations` row is the seed's bookkeeping in the
database: the events handled and where the feed is). A PROBLEM line names what is wrong and what the table does
have; fix the `--set` and run it again. A NOTE line is to read and act on. Then the same command with `--write`.

When the amount is typed in (a raw field), a payment does not change it: the row would stay due. Propose a
worked-out amount that subtracts the payments, and write it with the owner's yes:

```
AmountPaid  (aggregation)  =SUMIFS(Payments!{{Amount}}, Payments!{{Registration}}, Registrations!{{RegistrationId}})
AmountToPay (calculated)   ={{Fee}} - COALESCE({{AmountPaid}}, 0)
```

then `--set payAmountField=AmountToPay`.

**With the sign-in seed:** the install's NOTE says when `/api/stripe` is not yet among its open paths. Run what it
says (`node server/magic-links/scripts/install.mjs --set publicPaths=<what it has>,/api/stripe --write`). Stripe's
doorbell and guests need it; this seed still refuses what needs a person or the owner.

In `server/package.json` add `pg` if it is not there (`cd server && npm install pg`). In `server/src/server.js`,
after the sign-in seed's lines when it is installed, ABOVE the project's routes and the generated API:

```js
import { stripePayments } from '../stripe/server/index.js';

const payments = stripePayments({ pool, signIn });   // signIn: the sign-in seed's magicLinks(...); without it: { pool }
app.use(payments.middleware);
// ...the project's routes...
await payments.start();                              // before app.listen
```

Without the sign-in seed, `pool` is `new pg.Pool({ connectionString: process.env.DATABASE_URL })`. If the project
protects owner pages its own way, pass `isOwner: (req) => ...`; otherwise the owner page opens in Dev only.

Works when: the dry run has no PROBLEM line, the `--write` run exits 0, running it again says "Nothing to change",
and the doctor's `mapping`, `server` and `start` lines are `ok`.

## 6. Rebuild, then check and sync in Dev

Rebuild (the editor's Rebuild, or `effortless build` and a restart of the backend). On start the server checks the
keys and the account, syncs the catalog to Stripe (the rulebook wins), and starts reading events. Then:

```bash
node server/stripe/scripts/doctor.mjs
```

and open `/api/stripe/setup` (as the owner: in Dev, anyone; with the sign-in seed, an admin). It shows the account
check, the keys (masked), the sync report in words ("Gold's price was changed in Stripe; set back to $49") and the
feed. Read the sync report to the owner. Changes to products and prices are made in the rulebook, never in Stripe:
each product in Stripe carries an `edit_in` link back here.

Works when: the doctor prints "Everything is wired" and the setup page shows no red line.

## 7. Pay once with a test card in Dev

From the app (step 8) or the setup page, pay a row or a price with `4242 4242 4242 4242`, any future date, any CVC.
`4000 0025 0000 3155` asks for 3-D Secure; `4000 0000 0000 0002` is declined.

Works when: a row appears in `Payments` (with the Stripe payment id, the amount, and the paid row or price), the
row's amount due drops by it, and the owner page shows it.

## 8. The app

In `app/index.html` load the elements once:

```html
<script type="module" src="/api/stripe/ui/stripe-ui.js"></script>
```

and put them where the app takes payment:

- `<stripe-pay row="r1" label="Pay the fee"></stripe-pay>` on a row's page: shows what it owes now ("Pay the fee
  $120.00"), "Nothing to pay." when nothing is due, and a signed-in buyer's saved card ("with Visa ending 4242").
  The card form opens in a panel over the page (Stripe's own frame); `hosted` sends the buyer to Stripe's page
  instead.
- `<stripe-catalog></stripe-catalog>`: the rulebook's products and prices, each with its Buy or Subscribe button; or
  `<stripe-pay price="gold-monthly"></stripe-pay>` for one price.
- `<stripe-return></stripe-return>` on the page `successPath` points at (default `/`): back from Stripe's page it says
  "Paid" at once, with the receipt.
- `<stripe-portal></stripe-portal>` for subscribers: their Stripe page to change the card or cancel.
- `<stripe-card></stripe-card>` on the signed-in person's own page (Account, Profile, My plan): their saved card,
  **Change card** (Stripe's form saves a new one and charges nothing) and **Forget this card**. Put it in every app
  that keeps cards (`savedCards`); it shows nothing for a guest. With a saved card, a catalog Buy offers "Buy with
  Visa ending 4242" (then Confirm) beside "Another card"; a subscription always starts on Stripe's page.
- A link to `/api/stripe/setup` for the owner (with the sign-in seed: the admins).

After a payment the elements fire `stripe-paid` on `document` (`{ row, price, amount, paymentId }`): reload the
rows the app shows so the amount due updates. Colours follow `--stripe-accent`, `--stripe-bg`, `--stripe-fg`,
`--stripe-muted`, `--stripe-line`.

The routes underneath, all under `/api/stripe/` and same-origin (the session cookie goes with them), for an app that
draws its own buttons:

- `GET status`: configured? signed in? a saved card? what is sold; the publishable key and Stripe.js's address.
- `GET row/:id`: what that row owes now, as the caller may see it.
- `POST checkout` `{ row }` or `{ price, quantity }`, plus `embedded: true` for Stripe's embedded page: answers
  `{ url }` (go there) or `{ clientSecret }` (mount it with Stripe.js). Guests add `email`.
- `POST confirm` `{ sessionId }` (the `stripe_session` the success page comes back with), so the buyer sees "paid"
  at once.
- `POST pay-saved` `{ row }`, `POST remove-card`: a signed-in buyer's saved card.
- `POST portal`: a subscriber's Stripe customer portal.
- `GET receipt/:paymentId`: the receipt or invoice.
- `POST refund` `{ paymentId, amount?, reason?, attempt }`: the owner; `attempt` is a new id per refund form (a retry
  of the same form is the same refund).

Works when: in Dev the pay button takes a test payment end to end, the row then shows "Nothing to pay." (or what is
left), and the owner page lists the payment.

## 9. Publishing

Each published stage needs its own keys in its own Secrets: test keys on Beta, live keys on Production (the
`liveStages` setting). A wrong pair refuses to start, naming the stage and the key; so does a live account whose
charges are not enabled. The server registers its own Stripe webhook endpoint (a doorbell: the event is re-read from
Stripe, so there is no signing secret), at the stage's public address.

Works when: on the stage, the setup page shows the live account (on Production), the doorbell registered, and a
first real payment recorded.

**Publishing before you have the keys.** An owner without live keys yet ticks "Not set up yet" on the stage's Secrets
card. The platform then publishes the stage with `PW_SEEDS_WAITING` naming this seed: the server starts, calls neither
Stripe nor the database for payments, and `/api/stripe` answers 503 `payments_not_set_up`; the elements say "Payments
are not set up yet." The app needs no change for it. When the keys are typed in the stage's Secrets, publish again.

## What not to do

- Do not ask for a key in the chat, or put one in a file, the rulebook, the config or a log.
- Do not use the editor's "Save changes" with `Payments`, `Refunds` or `Subscriptions`: they are what Stripe
  reported (sync tables, `data: []`), and saving would write database rows back into the rulebook.
- Do not change products or prices in Stripe's dashboard: the next sync sets them back. Change them in the rulebook.
- Do not edit the SQL between the seed's markers in the `ERBCustomizations` row, or Dev's `postgres/02b-*.sql`
  copy: change `stripe.config.json` (install.mjs `--set`) and re-run install.mjs.
- Do not make a negative payment for a refund: a refund is its own row in `Refunds`.
