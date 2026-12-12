-- Side Chair schema. Postgres 13 or newer.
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
  -- The owner can set this by hand. The system sets banned at the second strike
  -- and payment_due when the $25 card charge fails.
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned', 'payment_due')),
  is_owner           boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- One reservation per professional per day. Each shift or block added to it is a part.
CREATE TABLE reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id),
  service_date date NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, service_date)
);

CREATE TABLE parts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL REFERENCES reservations (id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('shift', 'block')),
  chair_count    int  NOT NULL CHECK (chair_count IN (1, 2)),
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL CHECK (ends_at > starts_at),
  price_cents    int  NOT NULL,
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

-- One row per chair per part. The exclusion rule makes double booking impossible,
-- even when two professionals book at the same moment.
CREATE TABLE part_chairs (
  part_id uuid NOT NULL REFERENCES parts (id) ON DELETE CASCADE,
  chair   int  NOT NULL CHECK (chair IN (1, 2)),
  during  tstzrange NOT NULL,
  PRIMARY KEY (part_id, chair),
  EXCLUDE USING gist (chair WITH =, during WITH &&)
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

-- Uncleared rows are the strike count. One strike per shift at most.
CREATE TABLE strikes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id),
  part_id    uuid NOT NULL UNIQUE REFERENCES parts (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz
);

CREATE TABLE reminder_jobs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id    uuid NOT NULL REFERENCES parts (id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('t-60', 't-30', 't-15', 'end', 'grace-10')),
  run_at     timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  sent_at    timestamptz,
  twilio_sid text,
  UNIQUE (part_id, kind)
);
CREATE INDEX reminder_jobs_due_idx ON reminder_jobs (status, run_at);

-- Audit trail for everything the owner does by hand.
CREATE TABLE owner_actions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES users (id),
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
