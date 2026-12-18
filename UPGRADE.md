# Moving a project to a newer version of the seed (for the engine)

The seed's folder is `server/stripe/`; its version is `seed.version` in its `effortless-seed.json`, and
`CHANGELOG.md` says what each version changed and what a project must do. Read the CHANGELOG entries between the
project's version and the new one first.

## 1. Keep the project's answers, replace the rest

```bash
cp server/stripe/stripe.config.json /tmp/stripe-config.json
effortless cloneSeed effortlessapi/effortless-stripe /tmp/stripe-new && rm -rf /tmp/stripe-new/.git
rm -rf server/stripe && mv /tmp/stripe-new server/stripe
cp /tmp/stripe-config.json server/stripe/stripe.config.json
```

A setting the new version no longer knows makes every script stop with "unknown setting(s)": remove it (the
CHANGELOG says what replaced it). A new setting takes its default until set.

Works when: `node server/stripe/scripts/doctor.mjs` runs (it may report the rulebook as out of date).

## 2. Bring the rulebook up to date

```bash
node server/stripe/scripts/install.mjs           # dry run: usually "update the seed's ... block" and new fields
node server/stripe/scripts/install.mjs --write
```

Tell the owner what it changes, then rebuild. Payments, refunds and subscriptions already recorded stay: the
events ledger is kept, and the pull feed only reads what it has not handled.

Works when: the doctor prints "Everything is wired" and the owner page shows no red line.

## 3. Follow the CHANGELOG's own steps for each version crossed

- **0.1.4 to 0.1.5**: a stage can be published without its keys ("Not set up yet" on its Secrets card; the platform
  sets `PW_SEEDS_WAITING`), and then runs with payments off instead of refusing to start. Replacing `server/stripe/`
  (step 1) is all: no setting, rulebook row, SQL, server wiring or page of the project changes, and install.mjs has
  nothing new to write.

Works when: every "a project must" line in the crossed entries is done.
