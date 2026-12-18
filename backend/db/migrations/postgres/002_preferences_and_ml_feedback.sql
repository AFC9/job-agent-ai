-- 002_preferences_and_ml_feedback.sql (PostgreSQL)
-- Persistent user preferences (including rich freeform preferences) and labeled ML training signals

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  skills_text TEXT NOT NULL DEFAULT '',
  qualifications_text TEXT NOT NULL DEFAULT '',
  target_roles_text TEXT NOT NULL DEFAULT '',
  experience_years DOUBLE PRECISION,
  preferred_location TEXT NOT NULL DEFAULT '',
  freeform_preferences TEXT NOT NULL DEFAULT '',
  preferences_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS job_feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  job_key TEXT NOT NULL,
  job_title TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL DEFAULT 'private',
  label TEXT NOT NULL CHECK (label IN ('great', 'okay', 'bad', 'applied', 'dismissed')),
  heuristic_score INTEGER,
  features_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_job_feedback_user ON job_feedback (user_id, created_at DESC);
