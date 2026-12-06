ALTER TABLE checks ADD COLUMN ping_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE checks ADD COLUMN correlated_started_at INTEGER;
ALTER TABLE checks ADD COLUMN slowdown_seconds INTEGER;
ALTER TABLE checks ADD COLUMN last_slow_alert_at INTEGER;
ALTER TABLE pings ADD COLUMN run_id TEXT;

CREATE TABLE runs (
  check_id INTEGER NOT NULL REFERENCES checks(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  started_at INTEGER,
  expected_at INTEGER,
  finished_at INTEGER,
  PRIMARY KEY (check_id, run_id)
);
CREATE INDEX idx_runs_open ON runs(check_id, started_at) WHERE finished_at IS NULL;
CREATE INDEX idx_runs_finished ON runs(finished_at);
