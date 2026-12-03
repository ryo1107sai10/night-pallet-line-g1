-- Existing runs and publication settings are preserved.
ALTER TABLE recruitment_intake_run
  DROP CONSTRAINT recruitment_intake_run_stage_check,
  ADD CONSTRAINT recruitment_intake_run_stage_check CHECK(stage IN ('invited','consent','name','station','age','age_review','complete','cancelled'));
