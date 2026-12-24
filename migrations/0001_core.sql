-- Gatepass schema. Runs with search_path set to the configured schema.

CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name varchar(255) NOT NULL,
  email varchar(254) NOT NULL UNIQUE,
  email_verified_at timestamptz,
  password text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_lowercase_check CHECK (email = lower(email))
);

-- Sessions and scanner devices. Only the SHA-256 of each token is stored.
CREATE TABLE auth_tokens (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  ability varchar(40) NOT NULL,
  last_used_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- '*' for a signed-in person, 'scan:<event id>' for a gate phone.
  CONSTRAINT auth_tokens_ability_check CHECK (ability = '*' OR ability ~ '^scan:[0-9]+$')
);
CREATE INDEX auth_tokens_user_id_index ON auth_tokens (user_id);
CREATE INDEX auth_tokens_expires_at_index ON auth_tokens (expires_at);

CREATE TABLE email_verification_codes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  -- HMAC with the app key: a leaked table cannot be brute-forced offline.
  code_hash char(64) NOT NULL,
  attempts smallint NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_verification_codes_user_index ON email_verification_codes (user_id, id DESC);

CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organiser_id bigint NOT NULL REFERENCES users ON DELETE RESTRICT,
  slug varchar(80) NOT NULL UNIQUE,
  title varchar(150) NOT NULL,
  description text,
  venue_name varchar(150) NOT NULL,
  venue_address varchar(255),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  timezone varchar(64) NOT NULL DEFAULT 'Africa/Lagos',
  currency char(3) NOT NULL DEFAULT 'NGN',
  status varchar(20) NOT NULL DEFAULT 'draft',
  published_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT events_status_check CHECK (status IN ('draft', 'published', 'cancelled')),
  CONSTRAINT events_dates_check CHECK (ends_at > starts_at)
);
CREATE INDEX events_status_starts_at_index ON events (status, starts_at);
CREATE INDEX events_organiser_id_index ON events (organiser_id);

CREATE TABLE ticket_types (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  description varchar(500),
  price_kobo bigint NOT NULL,
  capacity integer NOT NULL,
  reserved integer NOT NULL DEFAULT 0,
  sold integer NOT NULL DEFAULT 0,
  per_order_limit smallint NOT NULL DEFAULT 10,
  sales_starts_at timestamptz,
  sales_ends_at timestamptz,
  sort_order smallint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Last line of defence against overselling: even a buggy code path cannot
  -- commit more reservations and sales than the capacity.
  CONSTRAINT ticket_types_inventory_check CHECK (reserved >= 0 AND sold >= 0 AND sold + reserved <= capacity),
  CONSTRAINT ticket_types_price_check CHECK (price_kobo >= 0),
  CONSTRAINT ticket_types_limit_check CHECK (per_order_limit >= 1),
  CONSTRAINT ticket_types_sales_window_check CHECK (sales_starts_at IS NULL OR sales_ends_at IS NULL OR sales_ends_at > sales_starts_at)
);
CREATE INDEX ticket_types_event_index ON ticket_types (event_id, sort_order);

CREATE TABLE event_staff (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  role varchar(20) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, user_id),
  CONSTRAINT event_staff_role_check CHECK (role IN ('manager', 'scanner'))
);
CREATE INDEX event_staff_user_id_index ON event_staff (user_id);

CREATE TABLE staff_invitations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events ON DELETE CASCADE,
  email varchar(254) NOT NULL,
  role varchar(20) NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  invited_by bigint NOT NULL REFERENCES users ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by bigint REFERENCES users ON DELETE SET NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_invitations_role_check CHECK (role IN ('manager', 'scanner'))
);
CREATE INDEX staff_invitations_event_email_index ON staff_invitations (event_id, email);

CREATE TABLE orders (
  id uuid PRIMARY KEY,
  reference varchar(20) NOT NULL UNIQUE,
  event_id bigint NOT NULL REFERENCES events ON DELETE RESTRICT,
  buyer_name varchar(120) NOT NULL,
  buyer_email varchar(254) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'pending',
  total_kobo bigint NOT NULL,
  currency char(3) NOT NULL,
  idempotency_key varchar(100) NOT NULL UNIQUE,
  request_hash char(64) NOT NULL,
  -- Encrypted at rest; returned again on an idempotent replay.
  access_token text NOT NULL,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_total_check CHECK (total_kobo >= 0),
  CONSTRAINT orders_status_check CHECK (status IN ('pending', 'paid', 'expired', 'cancelled', 'failed', 'refund_pending', 'refunded', 'needs_review'))
);
CREATE INDEX orders_status_expires_at_index ON orders (status, expires_at);
CREATE INDEX orders_event_buyer_index ON orders (event_id, buyer_email, status);

CREATE TABLE order_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  ticket_type_id bigint NOT NULL REFERENCES ticket_types ON DELETE RESTRICT,
  quantity smallint NOT NULL,
  unit_price_kobo bigint NOT NULL,
  UNIQUE (order_id, ticket_type_id),
  CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT order_items_price_check CHECK (unit_price_kobo >= 0)
);
CREATE INDEX order_items_ticket_type_index ON order_items (ticket_type_id);

CREATE TABLE payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders ON DELETE RESTRICT,
  provider varchar(20) NOT NULL,
  reference varchar(40) NOT NULL UNIQUE,
  amount_kobo bigint NOT NULL,
  currency char(3) NOT NULL,
  status varchar(20) NOT NULL,
  authorization_url varchar(255),
  provider_transaction_id varchar(40),
  channel varchar(30),
  paid_amount_kobo bigint,
  paid_at timestamptz,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_status_check CHECK (status IN ('initializing', 'initialized', 'success', 'failed', 'abandoned'))
);
CREATE INDEX payments_status_created_at_index ON payments (status, created_at);

CREATE TABLE refunds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- One refund per payment, whatever else goes wrong.
  payment_id bigint NOT NULL UNIQUE REFERENCES payments ON DELETE RESTRICT,
  amount_kobo bigint NOT NULL,
  reason varchar(50) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'pending',
  provider_refund_id varchar(40),
  attempts smallint NOT NULL DEFAULT 0,
  last_error text,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refunds_status_check CHECK (status IN ('pending', 'submitted', 'processed', 'failed'))
);

CREATE TABLE webhook_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider varchar(20) NOT NULL,
  event_type varchar(60) NOT NULL,
  -- sha256 of the raw body: Paystack resends identical bodies on retry.
  body_hash char(64) NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  processed_at timestamptz,
  processing_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_events_type_index ON webhook_events (provider, event_type);

CREATE TABLE event_signing_keys (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL UNIQUE REFERENCES events ON DELETE CASCADE,
  key_id varchar(16) NOT NULL UNIQUE,
  public_key varchar(64) NOT NULL, -- base64 Ed25519, safe to publish
  secret_key text NOT NULL,        -- encrypted with APP_KEY
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE scanner_devices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  name varchar(60) NOT NULL,
  auth_token_id bigint UNIQUE,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scanner_devices_event_user_index ON scanner_devices (event_id, user_id);

CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders ON DELETE RESTRICT,
  ticket_type_id bigint NOT NULL REFERENCES ticket_types ON DELETE RESTRICT,
  event_id bigint NOT NULL REFERENCES events ON DELETE RESTRICT,
  status varchar(20) NOT NULL DEFAULT 'valid',
  used_at timestamptz,
  used_by_device_id bigint REFERENCES scanner_devices ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tickets_status_check CHECK (status IN ('valid', 'used', 'void'))
);
CREATE INDEX tickets_event_status_index ON tickets (event_id, status);
CREATE INDEX tickets_event_updated_index ON tickets (event_id, updated_at);
CREATE INDEX tickets_order_index ON tickets (order_id);

CREATE TABLE scans (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id bigint NOT NULL REFERENCES events ON DELETE CASCADE,
  ticket_id uuid REFERENCES tickets ON DELETE SET NULL,
  device_id bigint NOT NULL REFERENCES scanner_devices ON DELETE CASCADE,
  -- Generated on the phone, so a retried sync never records a scan twice.
  client_scan_id uuid UNIQUE,
  result varchar(20) NOT NULL,
  scanned_at timestamptz NOT NULL,
  device_scanned_at timestamptz,
  offline boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scans_result_check CHECK (result IN ('admitted', 'already_used', 'invalid', 'wrong_event', 'void', 'event_cancelled', 'conflict'))
);
CREATE INDEX scans_event_scanned_at_index ON scans (event_id, scanned_at);
CREATE INDEX scans_ticket_index ON scans (ticket_id);
CREATE INDEX scans_device_index ON scans (device_id);

-- Work that must survive a crash: emails, webhook processing, refunds. A job
-- is written in the same transaction as the change that needs it.
CREATE TABLE jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type varchar(40) NOT NULL,
  payload jsonb NOT NULL,
  unique_key varchar(120),
  status varchar(10) NOT NULL DEFAULT 'queued',
  attempts smallint NOT NULL DEFAULT 0,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_status_check CHECK (status IN ('queued', 'dead'))
);
CREATE INDEX jobs_due_index ON jobs (run_at, id) WHERE status = 'queued';
CREATE UNIQUE INDEX jobs_unique_key_index ON jobs (unique_key) WHERE status = 'queued' AND unique_key IS NOT NULL;

-- Shared by every server instance, unlike a counter in memory.
CREATE TABLE rate_limits (
  key char(64) PRIMARY KEY,
  hits integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_limits_expires_at_index ON rate_limits (expires_at);

-- When each scheduled task last started, so overlapping cron calls do not repeat it.
CREATE TABLE task_runs (
  name varchar(40) PRIMARY KEY,
  started_at timestamptz NOT NULL
);

-- Supabase can publish tables through its Data API to the roles below. The
-- browser must never reach these tables, so access is denied three ways: the
-- schema is not exposed, the roles have no grants, and RLS is on with no policy.
DO $$
DECLARE
  item record;
  api_role text;
BEGIN
  FOR item IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', item.tablename);
  END LOOP;

  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', current_schema());
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA %I FROM %I', current_schema(), api_role);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM %I', current_schema(), api_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %I FROM %I', current_schema(), api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON TABLES FROM %I', current_schema(), api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM %I', current_schema(), api_role);
    END IF;
  END LOOP;
END $$;
