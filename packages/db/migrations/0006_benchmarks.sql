-- Additive only. No accounts are provisioned and no historical hands are certified.
CREATE TABLE benchmark_experiments (
  id text PRIMARY KEY,
  manifest jsonb NOT NULL,
  manifest_hash text NOT NULL,
  encrypted_master jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- An authorization cannot be reused to reset its ceiling with a new manifest/seed.
CREATE UNIQUE INDEX benchmark_authorization_idx ON benchmark_experiments ((manifest->'config'->'budget'->>'authorizationId'));
CREATE TABLE benchmark_trials (
  experiment_id text NOT NULL REFERENCES benchmark_experiments(id),
  trial_index integer NOT NULL CHECK (trial_index >= 0),
  block_no integer NOT NULL CHECK (block_no >= 0),
  table_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','complete','invalid')),
  owner_id text,
  epoch integer,
  budget_session_id text UNIQUE REFERENCES budget_sessions(id),
  result jsonb,
  result_hash text,
  PRIMARY KEY(experiment_id,trial_index),
  CHECK ((status IN ('complete','invalid')) = (result IS NOT NULL AND result_hash IS NOT NULL))
);
CREATE INDEX benchmark_trials_block_idx ON benchmark_trials(experiment_id,block_no,status);
CREATE FUNCTION benchmark_trial_plan() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE planned jsonb;
BEGIN
  SELECT manifest->'schedule'->NEW.trial_index INTO planned FROM benchmark_experiments WHERE id=NEW.experiment_id;
  IF planned IS NULL OR planned->>'tableId' IS DISTINCT FROM NEW.table_id
    OR (planned->>'block')::int IS DISTINCT FROM NEW.block_no OR NEW.status<>'pending'
    THEN RAISE EXCEPTION 'trial does not match immutable plan'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER benchmark_trial_plan BEFORE INSERT ON benchmark_trials FOR EACH ROW EXECUTE FUNCTION benchmark_trial_plan();
ALTER TABLE budget_sessions ADD COLUMN experiment_id text REFERENCES benchmark_experiments(id);
CREATE INDEX budget_sessions_experiment_idx ON budget_sessions(experiment_id) WHERE experiment_id IS NOT NULL;
-- Snapshots refer to the actual seat session/configuration, never an original roster seat.
ALTER TABLE seat_sessions ADD COLUMN agent_config_hash text;
ALTER TABLE hand_participants ADD COLUMN agent_config_hash text;
ALTER TABLE ai_decisions ADD COLUMN agent_config_hash text;
CREATE FUNCTION benchmark_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'benchmark immutable record'; END $$;
CREATE TRIGGER benchmark_experiments_immutable BEFORE UPDATE OR DELETE ON benchmark_experiments
  FOR EACH ROW EXECUTE FUNCTION benchmark_immutable();
CREATE FUNCTION benchmark_trial_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'benchmark trial cannot be deleted'; END IF;
  IF OLD.experiment_id IS DISTINCT FROM NEW.experiment_id OR OLD.trial_index IS DISTINCT FROM NEW.trial_index
    OR OLD.block_no IS DISTINCT FROM NEW.block_no OR OLD.table_id IS DISTINCT FROM NEW.table_id
    OR OLD.status IN ('complete','invalid') OR (OLD.budget_session_id IS NOT NULL AND OLD.budget_session_id IS DISTINCT FROM NEW.budget_session_id)
    OR NOT ((OLD.status='pending' AND NEW.status='running') OR (OLD.status='running' AND NEW.status IN ('running','complete','invalid')))
    THEN RAISE EXCEPTION 'invalid benchmark trial transition'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER benchmark_trials_transition BEFORE UPDATE OR DELETE ON benchmark_trials
  FOR EACH ROW EXECUTE FUNCTION benchmark_trial_transition();
-- Budget scope is immutable after creation, including for a closed or recovered session.
CREATE FUNCTION benchmark_budget_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.experiment_id IS DISTINCT FROM NEW.experiment_id THEN RAISE EXCEPTION 'immutable budget experiment scope'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER benchmark_budget_scope BEFORE UPDATE ON budget_sessions
  FOR EACH ROW EXECUTE FUNCTION benchmark_budget_scope();
