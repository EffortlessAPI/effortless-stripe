# Changelog

## 0.1.5 (2026-12-18)

A stage can be published before it has its Stripe keys. The manifest says so (`platform.canWait`), and the platform
then marks the stage with `PW_SEEDS_WAITING` (a comma-separated list of seed ids) when the owner ticks "Not set up
yet" on the stage's Secrets card. With `effortless-stripe` in that list the seed is off and nothing else: `start()`
never throws and calls neither Stripe nor the database (no feed, no doorbell, no catalog sync), it logs once that
payments are not set up on the stage yet, `GET /api/stripe/status` answers `configured: false, waiting: true`, and
every other `/api/stripe` route (the doorbell included) answers 503 `{ ok: false, code: 'payments_not_set_up' }`.
The keys do not matter while the mark is there. The elements show "Payments are not set up yet." in grey (a disabled
pay button beside it; `<stripe-portal>` shows nothing), never an error. Without the mark nothing changes.
To take it: replace `server/stripe/` (UPGRADE.md); nothing else changes.

## 0.1.4 (2026-12-11)

A one-click purchase's confirmation cannot be answered by a double click: Cancel takes Buy's place, Pay is beside it,
says the amount ("Pay $350.00 with Visa ending 4242") and is held back for a second after it appears. To take it:
replace `server/stripe/` (UPGRADE.md); nothing else changes.

## 0.1.3 (2026-12-11)

Saved cards everywhere a signed-in person buys, and a place to manage the card.

- A catalog purchase (one-time price) offers to keep the card on Stripe's page, as paying a row already did.
- With a saved card, Buy offers "Buy with Visa ending 4242", then Confirm: no page. A double click is one charge
  (each purchase carries its own id); a card the bank wants confirmed goes to the page. A subscription still starts on
  Stripe's page.
- `<stripe-card>`: the person's saved card on an account page, Change card (saves a new one, charges nothing) and
  Forget this card.

To take it: UPGRADE.md (replace `server/stripe/`, keep the config); no rulebook change. Then put `<stripe-card>` on the
signed-in person's own page (INTEGRATE.md, step on the app's pages).

## 0.1.2 (2026-12-11)

Dev takes payments as soon as its database has the seed's schema, with no restart. The server checked the database
once, at its start; a Dev server started before the rebuild that built the seed's SQL in kept saying "no stripe schema
yet" (and the pay button stayed off) until someone restarted it. In Dev a request to /api/stripe now checks again, at
most every 5 seconds, while the server is not ready for a reason other than its keys. Beta and Production are
unchanged: one that cannot take payments still does not start. To take it: replace the project's server/stripe/server/
with this version's (UPGRADE.md); nothing else changes.

## 0.1.1 (2026-12-11)

Guest checkout, Collect tax and Saved cards are a choice of true / false: the platform's seed registry has no
boolean type and refused the seed. Same values, nothing for a project to do. check-seed now checks every setting's
type against the registry's list.

## 0.1.0 (2026-12-11)

The first version.

- Pay for a row (the amount read on the server) or from a catalog synced to Stripe (the rulebook wins).
- Embedded or hosted Checkout, saved cards, refunds, receipts or invoices, Stripe Tax, subscriptions and the
  customer portal.
- Events from a pull feed and a self-registering webhook that is only a doorbell; every record once.
- The account check, the fees in words with their sources, the owner page, candidates / install / doctor.
- Stripe-Version pinned to 2026-03-25.dahlia.
