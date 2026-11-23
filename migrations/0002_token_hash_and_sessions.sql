-- Ping tokens are no longer stored in plain text. The Worker writes:
--   token_hash: HMAC-SHA256(token) under a key derived from TOKEN_SECRET (or SESSION_SECRET), used for lookups
--   token_enc:  AES-GCM ciphertext of the token (separately derived key), so the admin UI can still show it
-- SQLite can't compute HMAC, so rows that already exist are converted lazily by the Worker (cron sweep,
-- admin list, or their next ping), which then overwrites the legacy `token` column with a non-secret
-- placeholder ('h:' || token_hash). That column is NOT NULL UNIQUE from 0001, so it can't be nulled
-- in place; a later migration will rebuild the table without it once every row has a token_hash.
ALTER TABLE checks ADD COLUMN token_hash TEXT;
ALTER TABLE checks ADD COLUMN token_enc  TEXT;
CREATE UNIQUE INDEX idx_checks_token_hash ON checks(token_hash);

-- Revocable admin sessions. The cookie carries "<id>.<HMAC(id)>"; a session is valid only while its
-- row exists and hasn't expired. Logout deletes the row; "sign out everywhere" deletes them all;
-- the cron prunes expired rows.
CREATE TABLE sessions (
  id          TEXT    PRIMARY KEY,                         -- random, 144 bits
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
