import { normalizeMfaCode } from './accountSecurity.ts';
import { describeAuthError } from './authErrors.ts';
import { MfaRequiredError, ServerClientError, type ServerClient, type ServerUser } from './client.ts';
import type { MfaCodeMode } from './MfaCodeField';

/** What SignInForm sends its two steps to: the server's own API, or the desktop app (directSignIn.ts). */
export type SignInClient = Pick<ServerClient, 'login' | 'verifyMfa'>;

export interface SignInFields {
  email: string;
  password: string;
  /** Set on the two-factor step. */
  challengeToken: string | null;
  code: string;
  codeMode: MfaCodeMode;
}

export type SignInStep =
  | { kind: 'signed-in'; user: ServerUser }
  /** The password was right: ask for the second step. */
  | { kind: 'code'; challengeToken: string }
  /** `restart`: the two-factor step cannot be tried again, so go back to the password. */
  | { kind: 'error'; error: unknown; message: string; restart: boolean };

export async function submitSignIn(client: SignInClient, fields: SignInFields): Promise<SignInStep> {
  const { email, password, challengeToken, code, codeMode } = fields;
  try {
    const user = challengeToken
      ? await client.verifyMfa(challengeToken, normalizeMfaCode(code, codeMode))
      : await client.login(email.trim(), password);
    return { kind: 'signed-in', user };
  } catch (error) {
    if (error instanceof MfaRequiredError) return { kind: 'code', challengeToken: error.challengeToken };
    const restart = !!challengeToken && error instanceof ServerClientError && error.code === 'invalid_challenge';
    return { kind: 'error', error, message: describeAuthError(error), restart };
  }
}
