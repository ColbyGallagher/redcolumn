// Sign-in for the desktop app's main process on a server the system browser cannot use (one with a
// self-signed certificate). Registered only with DESKTOP_DIRECT_AUTH. The password, lockout,
// two-factor and invite rules are the ones every other sign-in uses; only the request and the
// answer differ. The tokens are the same as the browser flow's.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { lockSignInAccount, withSignInAccount, type SignInProof } from './auth.ts';
import type { ServerConfig } from './config.ts';
import type { Database } from './db.ts';
import { desktopTokenResponse, issueDesktopTokens, type DesktopTokenPair } from './desktopAuth.ts';
import { acceptInvite, previewInvite } from './invites.ts';
import { authRateLimit, beginPasswordSignIn, lockoutPolicyOf } from './loginFlow.ts';
import type { NotificationSink } from './notifications.ts';
import type { EmailTransport } from './smtpMailer.ts';
import type { TotpKeys } from './totp.ts';
import { isTotpEnabled, verifyMfaChallenge } from './totpStore.ts';

/** Far more than any of these requests needs. */
const BODY_LIMIT = 16 * 1024;
const MAX_EMAIL = 320;
/** For a new password. One that already exists may be longer: nothing else that sets one has a limit. */
const MAX_NEW_PASSWORD = 1024;
const MAX_NAME = 200;
/** A host name; only the first 128 characters are kept. */
const MAX_DEVICE_NAME = 255;
const MAX_TOKEN = 128;
const MAX_CODE = 64;

/**
 * A string field of a request body, no longer than `max`. Missing reads as ''. Returns null for
 * anything else, including a control character or half a surrogate pair (the database refuses NUL and
 * the latter) where `anyCharacter` is not set.
 */
function field(body: unknown, name: string, max: number, options: { anyCharacter?: boolean } = {}): string | null {
  const value = body && typeof body === 'object' ? (body as Record<string, unknown>)[name] : undefined;
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max) return null;
  // eslint-disable-next-line no-control-regex
  if (!options.anyCharacter && /[\x00-\x1f\x7f]|\p{Surrogate}/u.test(value)) return null;
  return value;
}

const badRequest = (reply: FastifyReply) => reply.code(400).send({ error: 'invalid_request' });

/**
 * The app's main process sends no Origin header. Anything that does is a page: a web site, or the
 * app's own window, which must go through the main process. The server-wide origin check lets a
 * page on an allowed origin through, so these routes refuse every one.
 */
async function refusePages(request: FastifyRequest, reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  if (request.headers.origin !== undefined) return reply.code(403).send({ error: 'origin_not_allowed' });
}

export interface DesktopDirectAuthOptions {
  config: ServerConfig;
  db: Kysely<Database>;
  /** Null when two-factor is not configured on this server. */
  totpKeys: TotpKeys | null;
  notifications?: NotificationSink;
  emailTransport?: EmailTransport;
  logger?: Logger;
}

export function registerDesktopDirectRoutes(app: FastifyInstance, options: DesktopDirectAuthOptions): void {
  const { config, db, totpKeys } = options;
  const route = { config: authRateLimit(config), bodyLimit: BODY_LIMIT, onRequest: refusePages };

  /**
   * Tokens for a sign-in that was just checked, or null if the account has changed since: disabled,
   * another password, or, where no second factor was checked (`passwordOnly`), one now turned on.
   */
  const signIn = (
    userId: string,
    proof: SignInProof,
    passwordOnly: boolean,
    deviceName: string,
  ): Promise<DesktopTokenPair | null> =>
    withSignInAccount(db, userId, proof, async (trx, account) => {
      if (passwordOnly && (await isTotpEnabled(trx, userId))) return null;
      return issueDesktopTokens(trx, account, { deviceName });
    });

  app.post('/api/auth/desktop/password', route, async (request, reply) => {
    const email = field(request.body, 'email', MAX_EMAIL);
    const password = field(request.body, 'password', BODY_LIMIT, { anyCharacter: true });
    const deviceName = field(request.body, 'device_name', MAX_DEVICE_NAME);
    if (!email || !password || deviceName === null) return badRequest(reply);

    const step = await beginPasswordSignIn(db, config, totpKeys, email, password);
    if (step.kind === 'invalid') {
      // A locked account is answered exactly as a wrong password (see lockout.ts).
      if (step.locked) request.log.warn({ event: 'login_locked' }, 'Desktop sign-in refused: account is locked');
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    if (step.kind === 'mfa_unavailable') return reply.code(503).send({ error: 'totp_unavailable' });
    if (step.kind === 'mfa_required') {
      return reply.code(200).send({
        mfa_required: true,
        challenge_token: step.challengeToken,
        expires_at: step.challengeExpiresAt.toISOString(),
      });
    }
    const tokens = await signIn(step.user.id, step.passwordHash, true, deviceName);
    if (!tokens) return reply.code(401).send({ error: 'invalid_credentials' });
    return reply.code(200).send(desktopTokenResponse(tokens));
  });

  app.post('/api/auth/desktop/mfa', route, async (request, reply) => {
    if (!totpKeys) return reply.code(503).send({ error: 'totp_unavailable' });
    const challengeToken = field(request.body, 'challenge_token', MAX_TOKEN);
    const code = field(request.body, 'code', MAX_CODE);
    const deviceName = field(request.body, 'device_name', MAX_DEVICE_NAME);
    if (!challengeToken || !code || deviceName === null) return badRequest(reply);

    const checked = await verifyMfaChallenge(db, totpKeys, lockoutPolicyOf(config), challengeToken, code);
    if (!checked.ok) return reply.code(401).send({ error: checked.reason });
    const tokens = await signIn(checked.userId, checked.proof, false, deviceName);
    if (!tokens) return reply.code(401).send({ error: 'invalid_challenge' });
    return reply.code(200).send(desktopTokenResponse(tokens));
  });

  app.post('/api/auth/desktop/invite', route, async (request, reply) => {
    const inviteToken = field(request.body, 'invite_token', MAX_TOKEN);
    const name = field(request.body, 'name', MAX_NAME);
    const email = field(request.body, 'email', MAX_EMAIL);
    const password = field(request.body, 'password', MAX_NEW_PASSWORD, { anyCharacter: true });
    const deviceName = field(request.body, 'device_name', MAX_DEVICE_NAME);
    if (!inviteToken || name === null || !email || !password || deviceName === null) return badRequest(reply);

    // An invite for one address makes the account under that address whatever was typed, so a
    // different one is refused rather than leaving someone with an account they cannot find.
    const preview = await previewInvite(db, inviteToken);
    const invited = preview.ok ? preview.invite.email : null;
    if (invited !== null && invited.toLowerCase() !== email.trim().toLowerCase()) {
      return reply.code(403).send({ error: 'email_mismatch' });
    }

    let tokens: DesktopTokenPair | undefined;
    const result = await acceptInvite(db, inviteToken, {
      signedInUser: null,
      email,
      name,
      password,
      sessionTtlMs: config.sessionTtlMs,
      signInNewAccount: async (trx, userId) => {
        // Made by this transaction, so nothing else can have changed it: no password to compare.
        const account = await lockSignInAccount(trx, userId, null);
        if (!account) throw new Error('The new account is missing');
        tokens = await issueDesktopTokens(trx, account, { deviceName });
      },
      notifications: options.notifications,
      emailTransport: options.emailTransport,
      logger: options.logger,
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.code });
    if (!tokens) throw new Error('An invite was accepted without signing in');
    return reply.code(200).send(desktopTokenResponse(tokens));
  });
}
