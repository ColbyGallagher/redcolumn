import type { DesktopServersBridge, DesktopSignInError, DesktopSignInResult } from '../desktop/host.ts';
import { MfaRequiredError, ServerClientError, type ServerUser } from './client.ts';
import type { ServerModeConfig } from './config.ts';
import type { ServerAddress } from './serverAddress.ts';
import type { SignInClient } from './signInStep.ts';

/*
 * The desktop app's sign-in form for a workspace hosted on someone's computer, whose certificate
 * the system browser would refuse. The main process decides who may be sent a password
 * (apps/desktop/src/servers.ts); what is here only chooses which screen to show. Making an account
 * from an invite (H2.4) belongs here too.
 */

/**
 * Whether to show the form rather than the browser button: only for a hosted server that says it
 * takes it, or that could not be asked (`version` is empty), as the browser cannot reach it either.
 */
export function usesDirectSignIn(config: ServerModeConfig, server: ServerAddress | null): boolean {
  return !!server?.relocate && config.auth.local && (config.auth.desktopDirect === true || config.version === '');
}

const CODES: Record<DesktopSignInError, string> = {
  credentials: 'invalid_credentials',
  code: 'invalid_code',
  expired: 'invalid_challenge',
  'too-many': 'rate_limited',
  unreachable: 'server_unreachable',
  'wrong-computer': 'wrong_computer',
  off: 'direct_sign_in_off',
  'two-factor-unavailable': 'totp_unavailable',
  interrupted: 'sign_in_interrupted',
  failed: 'sign_in_failed',
};

/**
 * SignInForm's two steps through the desktop app, for the server the window is on now. Nothing is
 * sent once it is on another, and an answer that arrives after it has changed signs nobody in here
 * (the main process has kept the sign-in for the server it was made for).
 */
export function directSignInClient(
  bridge: Pick<DesktopServersBridge, 'signInDirect' | 'signInCode'>,
  workspace: { readonly storageKey: string },
): SignInClient {
  const server = workspace.storageKey;
  const sameServer = () => {
    if (workspace.storageKey !== server) throw new ServerClientError(0, 'sign_in_interrupted');
  };
  const ask = async (send: () => Promise<DesktopSignInResult>): Promise<ServerUser> => {
    sameServer();
    // A rejection is the app refusing the request itself; its text is not for the screen.
    const result = await send().catch((): DesktopSignInResult => ({ error: 'failed' }));
    sameServer();
    if ('user' in result) return result.user;
    if ('mfaRequired' in result) throw new MfaRequiredError(result.challengeToken);
    throw new ServerClientError(0, CODES[result.error] ?? 'sign_in_failed');
  };
  return {
    login: (email, password) => ask(() => bridge.signInDirect(server, email, password)),
    verifyMfa: (challengeToken, code) => ask(() => bridge.signInCode(server, challengeToken, code)),
  };
}
