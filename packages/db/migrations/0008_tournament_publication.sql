-- Phase 4: publication protections for championships and six-max sit-and-go tournaments.
-- No new tables, no column changes, no rows rewritten. No account or balance writes.
-- A terminal result can only be written while a row leaves 'pending'/'running' (0007), so this
-- guard applies to new publications only and never re-evaluates historical results.
--
-- complete (certified): every planned hand is terminal; played hands are complete and strictly rated;
--   unplayed hands were retired without play; recordings are valid; budget sessions are closed and settled.
-- complete (uncertified, sit-and-go only): the same, except a played hand may carry only decision-quality
--   reasons (corrected/timeout/fallback) caused by the agent itself (no budget or provider-error fallback).
--   No champion, standings or placements may be published.
-- invalid / not_needed: always publishable (recovery must never be blocked), but never with a winner.
CREATE FUNCTION championship_publication_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m jsonb;
  planned int[];
  uncertified boolean := NEW.result IS NOT NULL AND NEW.result->>'certification' = 'uncertified';
BEGIN
  IF NEW.status IN ('pending','running') THEN RETURN NEW; END IF;
  IF NEW.result->>'winner' IS NOT NULL AND NEW.status <> 'complete' THEN
    RAISE EXCEPTION 'only a complete result can name a winner';
  END IF;
  -- Phase 4 results carry an explicit certification; only a certified one is official.
  IF NEW.result ? 'certification' AND COALESCE(NEW.result->>'certification','') <> 'certified' AND (
      NEW.result->>'winner' IS NOT NULL
      OR (NEW.result ? 'standings' AND jsonb_typeof(NEW.result->'standings') <> 'null')
      OR (NEW.result ? 'placements' AND jsonb_typeof(NEW.result->'placements') <> 'null')
      OR COALESCE((NEW.result->>'official')::boolean, false)) THEN
    RAISE EXCEPTION 'an uncertified or invalid tournament cannot publish a champion or standings';
  END IF;
  IF NEW.result ? 'certification' AND NEW.status = 'complete' AND COALESCE(NEW.result->>'certification','') NOT IN ('certified','uncertified') THEN
    RAISE EXCEPTION 'a complete tournament must be certified or uncertified';
  END IF;
  IF NEW.status <> 'complete' THEN RETURN NEW; END IF;

  SELECT manifest INTO m FROM benchmark_experiments WHERE id = NEW.experiment_id;
  IF uncertified AND m->'config'->'championship'->>'format' IS DISTINCT FROM 'sit-and-go' THEN
    RAISE EXCEPTION 'only a sit-and-go tournament can be uncertified';
  END IF;
  IF TG_TABLE_NAME = 'championship_matches' THEN
    SELECT array_agg(x::int) INTO planned FROM jsonb_array_elements_text(m->'matches'->NEW.match_no->'trials') x;
  ELSE
    IF EXISTS (SELECT 1 FROM championship_matches WHERE experiment_id = NEW.experiment_id AND status IN ('pending','running','invalid')) THEN
      RAISE EXCEPTION 'championship published before every match is validly terminal';
    END IF;
    SELECT array_agg(trial_index) INTO planned FROM benchmark_trials WHERE experiment_id = NEW.experiment_id;
  END IF;
  IF planned IS NULL OR EXISTS (
    SELECT 1 FROM benchmark_trials t
    WHERE t.experiment_id = NEW.experiment_id AND t.trial_index = ANY(planned) AND NOT (
      (t.status = 'invalid' AND t.result->'reasons'->>0 LIKE 'not-played:%' AND t.budget_session_id IS NULL)
      OR (t.status = 'complete' AND t.result->>'status' = 'complete' AND (
        t.result->>'rated' = 'true'
        OR (uncertified AND jsonb_array_length(t.result->'reasons') > 0 AND t.result->'reasons' <@ '["corrected","timeout","fallback"]'::jsonb
          -- Only the agent's own fallbacks; budget refusals and provider errors are infrastructure.
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(t.result->'decisions') d
            WHERE d->>'category' IN ('fallback','timeout') AND d->>'source' NOT IN ('fallback_timeout','fallback_invalid'))))))
  ) THEN
    RAISE EXCEPTION 'result published over unfinished, interrupted or ineligible hands';
  END IF;
  IF EXISTS (
    SELECT 1 FROM benchmark_trials t
    LEFT JOIN arena_tables a ON a.id = t.table_id
    LEFT JOIN budget_sessions s ON s.id = t.budget_session_id
    WHERE t.experiment_id = NEW.experiment_id AND t.trial_index = ANY(planned) AND t.status = 'complete'
      AND (a.recording_status IS DISTINCT FROM 'valid' OR s.id IS NULL OR NOT s.closed
        OR NOT EXISTS (SELECT 1 FROM hands h WHERE h.id = t.result->>'handId' AND h.table_id = t.table_id AND h.status = 'complete')
        OR EXISTS (SELECT 1 FROM budget_requests r WHERE r.session_id = s.id AND r.settled_nano IS NULL))
  ) THEN
    RAISE EXCEPTION 'result published over an invalid recording or open accounting';
  END IF;
  IF TG_TABLE_NAME = 'championships' AND EXISTS (
    SELECT 1 FROM budget_sessions s WHERE s.experiment_id = NEW.experiment_id
      AND (NOT s.closed OR EXISTS (SELECT 1 FROM budget_requests r WHERE r.session_id = s.id AND r.settled_nano IS NULL))
  ) THEN
    RAISE EXCEPTION 'championship published with open experiment accounting';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER championship_publication_guard BEFORE UPDATE ON championships FOR EACH ROW EXECUTE FUNCTION championship_publication_guard();
CREATE TRIGGER championship_match_publication_guard BEFORE UPDATE ON championship_matches FOR EACH ROW EXECUTE FUNCTION championship_publication_guard();
