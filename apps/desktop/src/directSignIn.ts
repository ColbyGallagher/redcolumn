/**
 * The requests of in-app sign-in to a hosted server (servers.ts decides which server may be sent
 * them), and what its answers mean. Nothing sent or received is logged or put in an error.
 */
import { readJson } from './answer';
import type { DesktopServerUser } from './servers';

export type DirectSignInError =
  /** Wrong email or password, which a locked account also answers. */
  | 'credentials'
  | 'code'
  /** The two-factor step ran out, or was tried too often: start again from the password. */
  | 'expired'
  | 'too-many'
  | 'unreachable'
  /** Another key answered at the server's address. Nothing was sent to it. */
  | 'wrong-computer'
  /** The server, or this kind of server, signs in through the system browser. */
  | 'off'
  | 'two-factor-unavailable'
  /** Signed out, or signed in by another request, while this one was under way. */
  | 'interrupted'
  | 'failed';

export type DirectSignInResult =
  | { user: DesktopServerUser }
  | { mfaRequired: true; challengeToken: string }
  | { error: DirectSignInError };

export interface DirectTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  /** As the server sent it: the caller checks it. */
  user: unknown;
}

export type DirectReply = { tokens: DirectTokens } | Exclude<DirectSignInResult, { user: DesktopServerUser }>;

/** A server that has not answered by now is not going to. */
const ANSWER_MS = 30_000;

const ERRORS: Record<string, DirectSignInError> = {
  invalid_credentials: 'credentials',
  invalid_code: 'code',
  invalid_challenge: 'expired',
  totp_unavailable: 'two-factor-unavailable',
};

export async function sendDirect(send: typeof fetch, url: string, fields: Record<string, string>): Promise<DirectReply> {
  let status: number;
  let body: Record<string, unknown> | null;
  try {
    const res = await send(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(fields),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    status = res.status;
    body = (await readJson(res).catch(() => null)) as Record<string, unknown> | null;
  } catch {
    return { error: 'unreachable' };
  }
  // The routes are only there when the server allows this sign-in.
  if (status === 404) return { error: 'off' };
  if (status === 429) return { error: 'too-many' };
  if (status !== 200) return { error: (typeof body?.error === 'string' && Object.hasOwn(ERRORS, body.error) && ERRORS[body.error]) || 'failed' };
  if (!body) return { error: 'failed' };
  if (body.mfa_required === true) {
    const challengeToken = body.challenge_token;
    return typeof challengeToken === 'string' && challengeToken ? { mfaRequired: true, challengeToken } : { error: 'failed' };
  }
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
  const expiresIn = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 900;
  if (!accessToken || !refreshToken) return { error: 'failed' };
  return { tokens: { accessToken, refreshToken, expiresIn, user: body.user } };
}
