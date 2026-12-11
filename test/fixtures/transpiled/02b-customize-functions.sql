-- ============================================================================
-- SEEDED FROM: rulebook table ERBCustomizations, row "02b-customize-functions.sql" (SQLCode).
-- A COPY OF THE ROW. Do not edit. Dev's reset runs this file; a stage runs the
-- row (update-effortless-schema.sql), so an edit made here never reaches one.
-- Edit the row, then delete this file: it is written once and never
-- overwritten, so Dev keeps running the old copy until it is reseeded.
-- ============================================================================

-- >>> effortless-stripe (02b-customize-functions.sql; written by server/stripe/scripts/install.mjs: re-run it, never edit here)
-- effortless-stripe: the seed's own bookkeeping, in a schema of its own (schema "stripe"). Becomes the seed's
-- block in the project's ERBCustomizations row "02b-customize-functions.sql": Dev runs it after every rebuild and
-- every published stage on every publish, as the database owner. Idempotent.
--
-- Nothing secret is kept here (no key, no card, no personal data): which Stripe events were handled, where the
-- pull feed has read to, and the last catalog sync's report. No request role reads it: the tables are the owner's,
-- and the server reaches them only through the functions below, which refuse to run inside a signed-in request
-- (app.jwt set, or the sign-in seed's ml_app role), so a person's query through the generated API cannot reach them.
--
-- The ledger belongs to the payments table it records into: when a rebuild makes that table anew (Dev does, and
-- its rows are gone), the ledger and the cursor start over, so the pull feed records the payments again.

CREATE SCHEMA IF NOT EXISTS stripe;
REVOKE ALL ON SCHEMA stripe FROM PUBLIC;
GRANT USAGE ON SCHEMA stripe TO PUBLIC;

CREATE TABLE IF NOT EXISTS stripe.events (
  event_id   text PRIMARY KEY,
  type       text NOT NULL,
  created    bigint NOT NULL,
  outcome    text NOT NULL,
  handled_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stripe.state (
  name  text PRIMARY KEY,
  value jsonb NOT NULL,
  at    timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON ALL TABLES IN SCHEMA stripe FROM PUBLIC;

-- Refuses a signed-in request: these are the server's, never a person's.
CREATE OR REPLACE FUNCTION stripe.server_only() RETURNS void
LANGUAGE plpgsql STABLE AS $f$
BEGIN
  IF coalesce(current_setting('app.jwt', true), '') <> '' OR current_setting('role') = 'ml_app' THEN
    RAISE EXCEPTION 'stripe: the seed''s bookkeeping is the server''s, not a signed-in request''s' USING ERRCODE = '42501';
  END IF;
END $f$;

-- Starts a run of the feed or the doorbell: the ledger is for this payments table, or it starts over.
-- Returns true when it started over.
CREATE OR REPLACE FUNCTION stripe.begin(payments_table text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
DECLARE want jsonb; had jsonb;
BEGIN
  PERFORM stripe.server_only();
  want := to_jsonb(coalesce(to_regclass('public.' || quote_ident(payments_table))::oid::text, 'none'));
  SELECT value INTO had FROM stripe.state WHERE name = 'epoch';
  IF had IS NOT DISTINCT FROM want THEN RETURN false; END IF;
  DELETE FROM stripe.events;
  DELETE FROM stripe.state WHERE name IN ('cursor', 'epoch');
  INSERT INTO stripe.state (name, value) VALUES ('epoch', want);
  RETURN had IS NOT NULL;
END $f$;

CREATE OR REPLACE FUNCTION stripe.handled(event_id text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
BEGIN
  PERFORM stripe.server_only();
  RETURN EXISTS (SELECT 1 FROM stripe.events e WHERE e.event_id = handled.event_id);
END $f$;

CREATE OR REPLACE FUNCTION stripe.mark(event_id text, type text, created bigint, outcome text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
BEGIN
  PERFORM stripe.server_only();
  INSERT INTO stripe.events (event_id, type, created, outcome) VALUES (mark.event_id, mark.type, mark.created, mark.outcome)
  ON CONFLICT ON CONSTRAINT events_pkey DO NOTHING;
  RETURN FOUND;
END $f$;

CREATE OR REPLACE FUNCTION stripe.get(name text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
BEGIN
  PERFORM stripe.server_only();
  RETURN (SELECT s.value FROM stripe.state s WHERE s.name = get.name);
END $f$;

CREATE OR REPLACE FUNCTION stripe.put(name text, value jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
BEGIN
  PERFORM stripe.server_only();
  IF put.name = 'epoch' THEN RAISE EXCEPTION 'stripe: the epoch is stripe.begin''s'; END IF;
  INSERT INTO stripe.state (name, value, at) VALUES (put.name, put.value, now())
  ON CONFLICT ON CONSTRAINT state_pkey DO UPDATE SET value = EXCLUDED.value, at = now();
END $f$;

-- The newest handled events, for the owner page.
CREATE OR REPLACE FUNCTION stripe.recent(n integer DEFAULT 50)
RETURNS TABLE (event_id text, type text, created bigint, outcome text, handled_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, stripe AS $f$
BEGIN
  PERFORM stripe.server_only();
  RETURN QUERY SELECT e.event_id, e.type, e.created, e.outcome, e.handled_at FROM stripe.events e ORDER BY e.handled_at DESC, e.created DESC LIMIT least(n, 500);
END $f$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA stripe FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stripe.server_only(), stripe.begin(text), stripe.handled(text), stripe.mark(text, text, bigint, text),
  stripe.get(text), stripe.put(text, jsonb), stripe.recent(integer) TO PUBLIC;
-- <<< effortless-stripe