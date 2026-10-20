-- Accounting is provisioned only by an explicit operator import. No account or money is seeded here.
CREATE TABLE budget_accounts (
  id text PRIMARY KEY,
  total_nano bigint NOT NULL CHECK (total_nano > 0 AND total_nano <= 9007199254740991),
  spent_nano bigint NOT NULL DEFAULT 0 CHECK (spent_nano >= 0),
  reported_nano bigint NOT NULL DEFAULT 0,
  unreported_nano bigint NOT NULL DEFAULT 0,
  reserved_total_nano bigint NOT NULL DEFAULT 0,
  overrun_nano bigint NOT NULL DEFAULT 0,
  requests bigint NOT NULL DEFAULT 0,
  refused bigint NOT NULL DEFAULT 0,
  import_hash text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE budget_sessions (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES budget_accounts(id),
  cap_nano bigint NOT NULL CHECK (cap_nano > 0),
  per_decision_nano bigint NOT NULL CHECK (per_decision_nano > 0),
  owner_key text NOT NULL,
  owner_id text NOT NULL,
  epoch integer NOT NULL,
  closed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX budget_sessions_owner_idx ON budget_sessions(owner_key, owner_id, epoch);
CREATE TABLE budget_requests (
  account_id text NOT NULL REFERENCES budget_accounts(id),
  request_key text NOT NULL,
  session_id text NOT NULL REFERENCES budget_sessions(id),
  decision_key text NOT NULL,
  model_id text NOT NULL,
  reserved_nano bigint NOT NULL CHECK (reserved_nano >= 0),
  decision_record jsonb,
  dispatched boolean NOT NULL DEFAULT false,
  settled_nano bigint,
  cost_kind text CHECK (cost_kind IN ('reported', 'estimated', 'recovered')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  settled_at timestamptz,
  PRIMARY KEY (account_id, request_key)
);
CREATE INDEX budget_requests_session_idx ON budget_requests(session_id);
ALTER TABLE arena_tables ADD COLUMN recording_status text NOT NULL DEFAULT 'legacy'
  CHECK (recording_status IN ('legacy', 'recording', 'valid', 'invalid'));
ALTER TABLE arena_tables ADD COLUMN invalid_reason text;
