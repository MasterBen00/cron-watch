-- Checks: one per scheduled job we expect to hear from.
CREATE TABLE checks (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  token             TEXT    NOT NULL UNIQUE,                 -- secret, in the ping URL
  public_id         TEXT    NOT NULL UNIQUE,                 -- non-secret, for the badge
  name              TEXT    NOT NULL,
  description       TEXT,
  schedule_kind     TEXT    NOT NULL DEFAULT 'period',       -- period | cron
  period_seconds    INTEGER,                                 -- for kind = period
  cron_expr         TEXT,                                    -- for kind = cron (5 fields)
  timezone          TEXT    NOT NULL DEFAULT 'Asia/Dhaka',   -- for kind = cron
  grace_seconds     INTEGER NOT NULL DEFAULT 300,
  webhook_url       TEXT,                                    -- optional per-check alert webhook
  paused            INTEGER NOT NULL DEFAULT 0,
  -- runtime state
  status            TEXT    NOT NULL DEFAULT 'new',          -- new | up | late | down | paused
  last_ping_at      INTEGER,                                 -- epoch ms of the last success/fail
  last_ping_kind    TEXT,                                    -- success | fail
  started_at        INTEGER,                                 -- epoch ms of an open /start, else NULL
  last_duration_ms  INTEGER,
  next_due_at       INTEGER,                                 -- when the next ping is expected
  last_change_at    INTEGER,
  last_alert_at     INTEGER,
  last_alert_state  TEXT,                                    -- down | up
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_checks_paused ON checks(paused);

-- Ping history (capped per check and by age; pruned by the cron).
CREATE TABLE pings (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id     INTEGER NOT NULL REFERENCES checks(id) ON DELETE CASCADE,
  ts           INTEGER NOT NULL,                             -- epoch ms
  kind         TEXT    NOT NULL,                             -- success | start | fail | missed
  late         INTEGER NOT NULL DEFAULT 0,                   -- success that arrived after it was due
  exit_code    INTEGER,
  duration_ms  INTEGER,                                      -- when a /start preceded it
  body         TEXT,                                         -- first ~10 KB of the request body
  method       TEXT,
  source_ip    TEXT,
  user_agent   TEXT
);
CREATE INDEX idx_pings_check_id ON pings(check_id, id);
CREATE INDEX idx_pings_ts ON pings(ts);
