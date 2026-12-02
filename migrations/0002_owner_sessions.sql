-- Opaque session tokens are stored only as a keyed digest.
CREATE TABLE owner_sessions (
  id TEXT PRIMARY KEY CHECK (length(id) = 64),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX owner_sessions_expiry_idx ON owner_sessions (expires_at);
