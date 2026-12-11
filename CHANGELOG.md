# Changelog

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
