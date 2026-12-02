-- Desktop PKCE authorization codes and rotating refresh-token device sessions.

ALTER TABLE sessions ADD COLUMN refresh_family_id TEXT;

CREATE INDEX sessions_refresh_family_id_idx
  ON sessions (refresh_family_id)
  WHERE refresh_family_id IS NOT NULL;

CREATE TABLE desktop_auth_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX desktop_auth_codes_user_id_idx ON desktop_auth_codes (user_id);
CREATE INDEX desktop_auth_codes_expires_at_idx ON desktop_auth_codes (expires_at);

CREATE TABLE desktop_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  device_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ
);

CREATE INDEX desktop_refresh_tokens_family_id_idx ON desktop_refresh_tokens (family_id);
CREATE INDEX desktop_refresh_tokens_user_id_idx ON desktop_refresh_tokens (user_id);
CREATE INDEX desktop_refresh_tokens_expires_at_idx ON desktop_refresh_tokens (expires_at);
