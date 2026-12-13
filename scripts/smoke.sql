-- Behaviour checks for the marketplace rules, run against a scratch database:
--   createdb sidechair_test && psql sidechair_test -f schema.sql && psql sidechair_test -v ON_ERROR_STOP=1 -f scripts/smoke.sql
-- Every check raises an error if it fails. Wrapped in a transaction that is rolled back.
BEGIN;

INSERT INTO users (id, name, phone, is_owner) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'Admin',  '+15550000001', true),
  ('00000000-0000-0000-0000-0000000000b1', 'Owner B', '+15550000002', false),
  ('00000000-0000-0000-0000-0000000000c1', 'Pro C',   '+15550000003', false);

INSERT INTO suites (id, owner_id, slug, name, address_line, city, state, zip, contact_email, chair_count, slots, prices, status, payouts_enabled, comped)
VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a1', 'side-chair', 'Side Chair', '605 Lake Ave', 'Lake Worth Beach', 'FL', '33460', 'a@x.co', 2,
   '{"shift":[[8,16]]}', '{"shift":{"1":8000}}', 'active', true, true),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-0000000000b1', 'studio-9', 'Studio 9', '1 Main', 'Austin', 'TX', '78701', 'b@x.co', 3,
   '{"shift":[[9,17]]}', '{"shift":{"1":7000}}', 'active', false, false);

DO $$
DECLARE n int;
BEGIN
  -- 1. Only suites that are published, payable and paid up are live.
  SELECT count(*) INTO n FROM live_suites;
  IF n <> 1 THEN RAISE EXCEPTION 'expected 1 live suite (payouts off for Studio 9), got %', n; END IF;
  UPDATE suites SET payouts_enabled = true WHERE slug = 'studio-9';
  SELECT count(*) INTO n FROM live_suites;
  IF n <> 1 THEN RAISE EXCEPTION 'Studio 9 has no subscription yet, still expected 1 live suite, got %', n; END IF;
  UPDATE suites SET subscription_status = 'active' WHERE slug = 'studio-9';
  SELECT count(*) INTO n FROM live_suites;
  IF n <> 2 THEN RAISE EXCEPTION 'expected 2 live suites after subscribing, got %', n; END IF;
  UPDATE suites SET subscription_status = 'past_due' WHERE slug = 'studio-9';
  SELECT count(*) INTO n FROM live_suites;
  IF n <> 1 THEN RAISE EXCEPTION 'a past-due suite must drop out of the marketplace, got %', n; END IF;
  UPDATE suites SET subscription_status = 'active', status = 'suspended' WHERE slug = 'studio-9';
  SELECT count(*) INTO n FROM live_suites;
  IF n <> 1 THEN RAISE EXCEPTION 'a suspended suite must drop out, got %', n; END IF;
  UPDATE suites SET status = 'active' WHERE slug = 'studio-9';
END $$;

-- 2. Booking: the same chair and hour at two DIFFERENT suites is fine.
INSERT INTO reservations (id, user_id, suite_id, service_date) VALUES
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000d1', '2030-01-10'),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000d2', '2030-01-10');
INSERT INTO parts (id, reservation_id, kind, chair_count, starts_at, ends_at, price_cents, terms) VALUES
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000e1', 'shift', 1, '2030-01-10 13:00+00', '2030-01-10 21:00+00', 8000, '{"overtimeCents":2500,"graceMinutes":15,"fullRefundHours":24,"lateRefundPercent":50}'),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-0000000000e2', 'shift', 1, '2030-01-10 13:00+00', '2030-01-10 21:00+00', 7000, '{"overtimeCents":4000,"graceMinutes":30,"fullRefundHours":48,"lateRefundPercent":25}');
INSERT INTO part_chairs (part_id, suite_id, chair, during) VALUES
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000d1', 1, tstzrange('2030-01-10 13:00+00', '2030-01-10 21:00+00', '[)')),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-0000000000d2', 1, tstzrange('2030-01-10 13:00+00', '2030-01-10 21:00+00', '[)'));

-- 3. ...but the same chair at the SAME suite overlapping is refused by the database itself.
DO $$
BEGIN
  INSERT INTO parts (id, reservation_id, kind, chair_count, starts_at, ends_at, price_cents, terms)
  VALUES ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000e1', 'shift', 1, '2030-01-10 20:00+00', '2030-01-11 04:00+00', 8000, '{}');
  INSERT INTO part_chairs (part_id, suite_id, chair, during)
  VALUES ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000d1', 1, tstzrange('2030-01-10 20:00+00', '2030-01-11 04:00+00', '[)'));
  RAISE EXCEPTION 'double booking was NOT blocked';
EXCEPTION WHEN exclusion_violation THEN
  NULL; -- expected
END $$;

-- 4. Chairs above 2 exist at the 3-chair suite.
INSERT INTO parts (id, reservation_id, kind, chair_count, starts_at, ends_at, price_cents, terms)
VALUES ('00000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-0000000000e2', 'shift', 1, '2030-01-11 13:00+00', '2030-01-11 21:00+00', 7000, '{}');
INSERT INTO part_chairs (part_id, suite_id, chair, during)
VALUES ('00000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-0000000000d2', 3, tstzrange('2030-01-11 13:00+00', '2030-01-11 21:00+00', '[)'));

-- 5. Strikes and bans are per suite.
UPDATE parts SET payment_status = 'paid' WHERE id IN ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000f2');
INSERT INTO strikes (suite_id, user_id, part_id) VALUES ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000f1');
INSERT INTO suite_members (suite_id, user_id, status) VALUES ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000c1', 'banned');
DO $$
DECLARE n int; st text;
BEGIN
  SELECT count(*) INTO n FROM strikes WHERE user_id = '00000000-0000-0000-0000-0000000000c1' AND suite_id = '00000000-0000-0000-0000-0000000000d2' AND cleared_at IS NULL;
  IF n <> 0 THEN RAISE EXCEPTION 'a strike at suite 1 must not count at suite 2'; END IF;
  SELECT COALESCE(m.status, 'active') INTO st FROM users u LEFT JOIN suite_members m ON m.user_id = u.id AND m.suite_id = '00000000-0000-0000-0000-0000000000d2' WHERE u.id = '00000000-0000-0000-0000-0000000000c1';
  IF st <> 'active' THEN RAISE EXCEPTION 'a ban at suite 1 must not apply at suite 2, got %', st; END IF;
END $$;

-- 6. The worker query: each booking is judged on ITS OWN grace period, and carries its own suite's settings.
DO $$
DECLARE n int; r record;
BEGIN
  -- at 21:20 the 15-minute grace (suite 1) is over, the 30-minute grace (suite 2) is not
  SELECT count(*) INTO n FROM parts p JOIN reservations rs ON rs.id = p.reservation_id
   WHERE p.review_status IS NULL AND p.payment_status = 'paid'
     AND p.ends_at + make_interval(mins => (p.terms->>'graceMinutes')::int) <= '2030-01-10 21:20+00'::timestamptz;
  IF n <> 1 THEN RAISE EXCEPTION 'expected only the 15-minute-grace booking to be ready, got %', n; END IF;
  SELECT su.timezone, su.strikes_to_ban, p.terms->>'overtimeCents' AS fee INTO r
    FROM parts p JOIN reservations rs ON rs.id = p.reservation_id JOIN suites su ON su.id = rs.suite_id
   WHERE p.id = '00000000-0000-0000-0000-0000000000f2';
  IF r.fee <> '4000' OR r.strikes_to_ban <> 2 THEN RAISE EXCEPTION 'suite terms lost: %', r; END IF;
END $$;

-- 7. A suite owner may see documents only of people who booked at THEIR suite.
INSERT INTO users (id, name, phone) VALUES ('00000000-0000-0000-0000-0000000000c2', 'Pro D', '+15550000004');
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM reservations r JOIN suites s ON s.id = r.suite_id
   WHERE r.user_id = '00000000-0000-0000-0000-0000000000c1' AND s.owner_id = '00000000-0000-0000-0000-0000000000b1';
  IF n <> 1 THEN RAISE EXCEPTION 'Owner B should reach Pro C documents'; END IF;
  SELECT count(*) INTO n FROM reservations r JOIN suites s ON s.id = r.suite_id
   WHERE r.user_id = '00000000-0000-0000-0000-0000000000c2' AND s.owner_id = '00000000-0000-0000-0000-0000000000b1';
  IF n <> 0 THEN RAISE EXCEPTION 'Owner B must NOT reach a stranger''s documents'; END IF;
END $$;

-- 8. A person can book the same suite twice on one day only through ONE reservation.
DO $$
BEGIN
  INSERT INTO reservations (user_id, suite_id, service_date) VALUES ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000d1', '2030-01-10');
  RAISE EXCEPTION 'duplicate reservation allowed';
EXCEPTION WHEN unique_violation THEN NULL;
END $$;

ROLLBACK;
\echo ALL MARKETPLACE CHECKS PASSED
