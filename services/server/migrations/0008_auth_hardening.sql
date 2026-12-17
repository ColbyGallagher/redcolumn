-- Hardening for internet exposure: per-account login lockout, TOTP two-factor sign-in with
-- recovery codes, short-lived MFA challenges, and device details on sessions. Additive only.

ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_failed_login_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN locked_until TIMESTAMPTZ;

ALTER TABLE sessions ADD COLUMN user_agent TEXT;
ALTER TABLE sessions ADD COLUMN ip_address TEXT;

-- One row per user. A row with enabled_at NULL is an enrollment that has not been confirmed.
-- secret_ciphertext is AES-256-GCM (see totp.ts); last_used_step is the last accepted 30-second
-- step, so one code cannot be used twice.
CREATE TABLE user_totp (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  enabled_at TIMESTAMPTZ,
  last_used_step INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE user_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX user_recovery_codes_user_id_idx ON user_recovery_codes (user_id);

-- A password was accepted and the second factor is still owed. The token is opaque, hashed here,
-- single-use, and burned after too many wrong codes.
CREATE TABLE totp_challenges (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX totp_challenges_user_id_idx ON totp_challenges (user_id);
CREATE INDEX totp_challenges_expires_at_idx ON totp_challenges (expires_at);
