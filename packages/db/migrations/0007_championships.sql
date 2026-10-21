-- Championship orchestration references the Phase 2 experiment, trials and budget scope.
-- No account or balance writes. No historic recertification.
CREATE TABLE championships (
  experiment_id text PRIMARY KEY REFERENCES benchmark_experiments(id),
  status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','complete','invalid')),
  result jsonb,
  result_hash text,
  CHECK((status='running' AND result IS NULL AND result_hash IS NULL) OR (status<>'running' AND result IS NOT NULL AND result_hash IS NOT NULL))
);
CREATE TABLE championship_matches (
  experiment_id text NOT NULL REFERENCES championships(experiment_id),
  match_no integer NOT NULL CHECK(match_no>=0),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','complete','invalid','not_needed')),
  result jsonb,
  result_hash text,
  PRIMARY KEY(experiment_id,match_no),
  CHECK((status IN ('pending','running') AND result IS NULL AND result_hash IS NULL) OR (status NOT IN ('pending','running') AND result IS NOT NULL AND result_hash IS NOT NULL))
);
CREATE INDEX championship_matches_status_idx ON championship_matches(experiment_id,status,match_no);
CREATE FUNCTION championship_plan_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m jsonb;
BEGIN
  SELECT manifest INTO m FROM benchmark_experiments WHERE id=NEW.experiment_id;
  IF m->'config'->'championship' IS NULL THEN RAISE EXCEPTION 'not a championship plan'; END IF;
  IF TG_TABLE_NAME='championship_matches' THEN
    IF m->'matches'->NEW.match_no IS NULL OR NEW.status<>'pending' THEN RAISE EXCEPTION 'match outside immutable schedule'; END IF;
  ELSE
    IF NEW.status<>'running' THEN RAISE EXCEPTION 'invalid initial championship state'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER championship_plan_insert BEFORE INSERT ON championships FOR EACH ROW EXECUTE FUNCTION championship_plan_insert();
CREATE TRIGGER championship_match_plan_insert BEFORE INSERT ON championship_matches FOR EACH ROW EXECUTE FUNCTION championship_plan_insert();
CREATE FUNCTION championship_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'championship history cannot be deleted'; END IF;
  IF OLD.experiment_id IS DISTINCT FROM NEW.experiment_id OR OLD.status NOT IN ('pending','running')
    THEN RAISE EXCEPTION 'immutable championship result or identity'; END IF;
  IF TG_TABLE_NAME='championship_matches' THEN
    IF OLD.match_no IS DISTINCT FROM NEW.match_no OR NOT ((OLD.status='pending' AND NEW.status IN ('running','not_needed','invalid')) OR (OLD.status='running' AND NEW.status IN ('complete','invalid')))
      THEN RAISE EXCEPTION 'invalid match transition'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER championship_transition BEFORE UPDATE OR DELETE ON championships FOR EACH ROW EXECUTE FUNCTION championship_transition();
CREATE TRIGGER championship_match_transition BEFORE UPDATE OR DELETE ON championship_matches FOR EACH ROW EXECUTE FUNCTION championship_transition();
-- A director can retire an unused planned hand, but cannot erase a started or terminal trial.
CREATE OR REPLACE FUNCTION benchmark_trial_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'benchmark trial cannot be deleted'; END IF;
  IF OLD.experiment_id IS DISTINCT FROM NEW.experiment_id OR OLD.trial_index IS DISTINCT FROM NEW.trial_index
    OR OLD.block_no IS DISTINCT FROM NEW.block_no OR OLD.table_id IS DISTINCT FROM NEW.table_id
    OR OLD.status IN ('complete','invalid') OR (OLD.budget_session_id IS NOT NULL AND OLD.budget_session_id IS DISTINCT FROM NEW.budget_session_id)
    OR NOT ((OLD.status='pending' AND NEW.status='running') OR (OLD.status='running' AND NEW.status IN ('running','complete','invalid')) OR
      (OLD.status='pending' AND NEW.status='invalid' AND NEW.result->'reasons'->>0 LIKE 'not-played:%'
        AND EXISTS(SELECT 1 FROM benchmark_experiments WHERE id=OLD.experiment_id AND manifest->'config' ? 'championship')))
    THEN RAISE EXCEPTION 'invalid benchmark trial transition'; END IF;
  RETURN NEW;
END $$;
