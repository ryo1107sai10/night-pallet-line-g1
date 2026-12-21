-- Additive only. Existing runs, form answers, bookings and live drafts are untouched.
SET LOCAL lock_timeout='3s';
ALTER TABLE night.recruitment_intake_run
  DROP CONSTRAINT recruitment_intake_run_stage_check,
  ADD CONSTRAINT recruitment_intake_run_stage_check CHECK(stage IN
    ('invited','consent','name','station','age','age_review','question','post_question','complete','cancelled'));
ALTER TABLE night.workflow_response ADD COLUMN followup_box text;
