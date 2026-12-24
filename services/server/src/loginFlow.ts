// The password step of a sign-in, shared by the web login and the desktop sign-in page: lockout
// first, then the password, then (for an account with two-factor on) a challenge instead of a
// session. Finishing the second step is `verifyMfaChallenge` in totpStore.ts.
import type { Kysely } from 'kysely';
import { checkLoginCredentials, clearFailedLogins, type UserProfile } from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { createMfaChallenge, isTotpEnabled } from './totpStore.ts';
import type { TotpKeys } from './totp.ts';

export interface RateLimitRouteConfig {
  rateLimit: {
    max: number;
    timeWindow: number;
    keyGenerator: (request: { ip: string }) => string;
  };
}

/** Per-client-IP rate limit for a route, as a multiple of the login limit. */
export function authRateLimit(config: ServerConfig, factor = 1): RateLimitRouteConfig {
  return {
    rateLimit: {
      max: config.loginRateLimitMax * factor,
      timeWindow: config.loginRateLimitWindowMs,
      keyGenerator: (request) => request.ip,
    },
  };
}

export function lockoutPolicyOf(config: ServerConfig) {
  return { maxAttempts: config.authLockoutMaxAttempts, durationMs: config.authLockoutDurationMs };
}

export type PasswordStep =
  /** Wrong password, unknown email, disabled or locked account: all answered alike. */
  | { kind: 'invalid'; locked: boolean }
  /** The account needs a second factor and this server cannot check one. */
  | { kind: 'mfa_unavailable' }
  | { kind: 'mfa_required'; user: UserProfile; challengeToken: string; challengeExpiresAt: Date }
  /** The caller creates the session through `withSignInAccount` with this `passwordHash`. */
  | { kind: 'signed_in'; user: UserProfile; passwordHash: string };

export async function beginPasswordSignIn(
  db: Kysely<Database>,
  config: ServerConfig,
  keys: TotpKeys | null,
  email: string,
  password: string,
): Promise<PasswordStep> {
  const checked = await checkLoginCredentials(db, email, password, lockoutPolicyOf(config));
  if (!checked.ok) return { kind: 'invalid', locked: checked.locked };

  if (await isTotpEnabled(db, checked.user.id)) {
    // Failing closed: without the key the second factor cannot be checked, and skipping it would
    // let a password alone in.
    if (!keys) return { kind: 'mfa_unavailable' };
    const challenge = await createMfaChallenge(db, checked.user.id, checked.passwordHash);
    if (!challenge) return { kind: 'invalid', locked: false };
    return {
      kind: 'mfa_required',
      user: checked.user,
      challengeToken: challenge.token,
      challengeExpiresAt: challenge.expiresAt,
    };
  }

  await clearFailedLogins(db, checked.user.id);
  return { kind: 'signed_in', user: checked.user, passwordHash: checked.passwordHash };
}
