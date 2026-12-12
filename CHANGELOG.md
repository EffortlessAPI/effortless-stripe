# Changelog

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
