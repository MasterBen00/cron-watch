-- Optional per-check alert when a run takes this many times its usual duration. NULL = off.
ALTER TABLE checks ADD COLUMN slow_multiplier REAL;
