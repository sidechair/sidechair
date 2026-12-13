-- Side Chair marketplace schema. Postgres 13 or newer.
-- Run once:  psql "$DATABASE_URL" -f schema.sql

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  phone              text NOT NULL UNIQUE,
  email              text,
  -- Braiding only: needs insurance but no cosmetology license.
  braiding_only      boolean NOT NULL DEFAULT false,
  sms_consent_at     timestamptz,
  terms_version      text,
  terms_accepted_at  timestamptz,
  stripe_customer_id text UNIQUE,
  payment_method_id  text,
  -- Platform-wide standing. Only the platform admin changes it (a ban here blocks every suite).
  -- Each business owner bans or holds people at their own suite through suite_members.
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned', 'payment_due')),
  -- true only for the platform admin (the phone in OWNER_PHONE). Business owners are found through suites.owner_id.
  is_owner           boolean NOT NULL DEFAULT false,
  -- Chosen at sign-up. Professionals rent chairs and are free. Owners list suites and pay Side Chair a monthly fee.
  account_type       text NOT NULL DEFAULT 'professional' CHECK (account_type IN ('professional', 'owner')),
  created_at         timestamptz NOT NULL DEFAULT now()
);


-- ---------- Marketplace ----------

-- One row per salon or suite listed on Side Chair. A suite is listed and bookable only when
-- status is 'active', Stripe payouts are enabled, and the monthly subscription is paid (or comped).
CREATE TABLE suites (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            uuid NOT NULL REFERENCES users (id),
  slug                text NOT NULL UNIQUE,
  name                text NOT NULL,
  description         text NOT NULL DEFAULT '',
  -- A chair in a full salon, or in a private suite.
  venue_type          text NOT NULL DEFAULT 'suite' CHECK (venue_type IN ('salon', 'suite')),
  address_line        text NOT NULL,
  city                text NOT NULL,
  state               text NOT NULL,
  zip                 text NOT NULL,
  -- Found from the address when the suite is saved. Used only to search by distance; never shown.
  latitude            double precision,
  longitude           double precision,
  timezone            text NOT NULL DEFAULT 'America/New_York',
  contact_email       text NOT NULL,
  chair_count         int  NOT NULL CHECK (chair_count BETWEEN 1 AND 12),
  -- Clock hours in the suite's time zone, 25 = 1 am next day:  {"shift":[[8,16],[17,25]],"block":[[8,13]]}
  slots               jsonb NOT NULL,
  -- Cents by rental kind and number of chairs:  {"shift":{"1":8000,"2":10000},"block":{"1":5000}}
  prices              jsonb NOT NULL,
  overtime_cents      int  NOT NULL DEFAULT 2500 CHECK (overtime_cents BETWEEN 0 AND 50000),
  grace_minutes       int  NOT NULL DEFAULT 15 CHECK (grace_minutes BETWEEN 0 AND 120),
  strikes_to_ban      int  NOT NULL DEFAULT 2 CHECK (strikes_to_ban BETWEEN 1 AND 10),
  full_refund_hours   int  NOT NULL DEFAULT 24 CHECK (full_refund_hours BETWEEN 0 AND 336),
  late_refund_percent int  NOT NULL DEFAULT 50 CHECK (late_refund_percent BETWEEN 0 AND 100),
  require_insurance   boolean NOT NULL DEFAULT true,
  require_license     boolean NOT NULL DEFAULT true,
  house_rules         text NOT NULL DEFAULT '',
  -- draft: not listed yet. active: listed (if payouts and billing allow). paused: the owner hid it.
  -- suspended: the platform admin hid it.
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'suspended')),
  -- Stripe Connect (Express) account that rental money is paid out to.
  stripe_account_id   text UNIQUE,
  payouts_enabled     boolean NOT NULL DEFAULT false,
  -- The owner's monthly Side Chair subscription.
  subscription_id     text UNIQUE,
  subscription_status text,
  -- The platform admin can waive the subscription (for example the flagship suite).
  comped              boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX suites_owner_idx ON suites (owner_id);
CREATE INDEX suites_place_idx ON suites (state, city);

-- What shoppers can see and book. The one place the "is this suite really open" rule lives.
CREATE VIEW live_suites AS
  SELECT * FROM suites
   WHERE status = 'active'
     AND payouts_enabled
     AND (comped OR subscription_status IN ('trialing', 'active'));

CREATE TABLE suite_photos (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  suite_id     uuid NOT NULL REFERENCES suites (id) ON DELETE CASCADE,
  position     int  NOT NULL DEFAULT 0,
  caption      text NOT NULL DEFAULT '',
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
  bytes        bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX suite_photos_idx ON suite_photos (suite_id, position);

-- A professional's standing at one suite. Created the first time they book there.
CREATE TABLE suite_members (
  suite_id   uuid NOT NULL REFERENCES suites (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned', 'payment_due')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (suite_id, user_id)
);

-- One reservation per professional, per suite, per day. Each shift or block added to it is a part.
CREATE TABLE reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id),
  suite_id     uuid NOT NULL REFERENCES suites (id),
  service_date date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, suite_id, service_date)
);

CREATE TABLE parts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES reservations (id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('shift', 'block')),
  chair_count    int  NOT NULL CHECK (chair_count BETWEEN 1 AND 12),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL CHECK (ends_at > starts_at),
  price_cents    int  NOT NULL,
  -- The suite's terms as they were when this was booked, so a later change by the owner never
  -- changes what the professional agreed to: {overtimeCents, graceMinutes, fullRefundHours, lateRefundPercent}.
  terms          jsonb NOT NULL,
  -- Stamped by the server when the professional taps Done and cleaned up.
  checkout_at    timestamptz,
  -- NULL until the worker has judged the shift once the grace period is over.
  review_status  text CHECK (review_status IN ('ok', 'charged', 'charge_failed', 'reversed')),
  -- The rental fee. A new booking holds its chairs until it is paid or the hold runs out.
  -- refund_pending: cancelled, chairs freed, refund amount decided but not yet sent to Stripe.
  payment_status    text NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'paid', 'refund_pending', 'refunded')),
  payment_intent_id text,
  -- Stripe's checkout page for this booking. Closed if the hold runs out.
  checkout_session_id text,
  -- NULL until paid. true once Stripe confirms the card is on file; false means it is NOT, and
  -- the owner must be alerted because overtime cannot be charged.
  card_saved        boolean,
  hold_expires_at   timestamptz,
  cancelled_at      timestamptz,
  refund_cents      int
);
CREATE INDEX parts_review_idx ON parts (review_status, ends_at);

-- One row per chair per part. The exclusion rule makes double booking impossible in any suite,
-- even when two professionals book at the same moment.
CREATE TABLE part_chairs (
  part_id  uuid NOT NULL REFERENCES parts (id) ON DELETE CASCADE,
  suite_id uuid NOT NULL REFERENCES suites (id),
  chair    int  NOT NULL CHECK (chair BETWEEN 1 AND 12),
  during   tstzrange NOT NULL,
  PRIMARY KEY (part_id, chair),
  EXCLUDE USING gist (suite_id WITH =, chair WITH =, during WITH &&)
);

CREATE TABLE charges (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id                  uuid NOT NULL UNIQUE REFERENCES parts (id),
  user_id                  uuid NOT NULL REFERENCES users (id),
  amount_cents             int  NOT NULL,
  stripe_payment_intent_id text,
  status                   text NOT NULL CHECK (status IN ('succeeded', 'failed', 'refunded')),
  created_at               timestamptz NOT NULL DEFAULT now()
);

-- Uncleared rows are the strike count at that suite. One strike per shift at most.
CREATE TABLE strikes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  suite_id   uuid NOT NULL REFERENCES suites (id),
  user_id    uuid NOT NULL REFERENCES users (id),
  part_id    uuid NOT NULL UNIQUE REFERENCES parts (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz
);

CREATE TABLE reminder_jobs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id    uuid NOT NULL REFERENCES parts (id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('t-60', 't-30', 't-15', 'end', 'grace-warn')),
  run_at     timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  sent_at    timestamptz,
  twilio_sid text,
  UNIQUE (part_id, kind)
);
CREATE INDEX reminder_jobs_due_idx ON reminder_jobs (status, run_at);

-- Audit trail for everything a business owner or the platform admin does by hand.
CREATE TABLE owner_actions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES users (id),
  suite_id   uuid REFERENCES suites (id),
  action     text NOT NULL,
  target     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Sign in with a texted code. Codes are stored scrambled and expire after 10 minutes.
CREATE TABLE login_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone       text NOT NULL,
  code_hash   text NOT NULL,
  attempts    int  NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_codes_phone_idx ON login_codes (phone, created_at DESC);

-- The cookie holds a random token; only its hash is stored here.
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Proof of insurance and cosmetology license. Only the owner and the person themself can read these.
CREATE TABLE documents (
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('insurance', 'license')),
  filename     text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  bytes        bytea NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
