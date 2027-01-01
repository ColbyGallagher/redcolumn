// This app signing in to the server it hosts itself (the connectOwnHost seam in bridge.ts). The server
// is added and signed in to as any hosted one is (servers.ts): pinned to its key, the password sent
// once and not kept, the tokens held in the main process. No Electron imports.
import type { DesktopServers } from '../servers';
import type { ConnectResult, OwnHost } from './bridge';

export type OwnServers = Pick<DesktopServers, 'list' | 'setOwnHost' | 'addHostedServer' | 'select' | 'getAccessToken' | 'signInDirect' | 'signInCode'>;

export function ownHost(servers: OwnServers) {
  let hostId: string | null = null;
  const entry = () => (hostId === null ? undefined : servers.list().servers.find((s) => s.hostId === hostId));
  /** The second step of a sign-in, for an account with two-factor on. Kept here and nowhere else. */
  let challenge: { name: string; token: string } | undefined;

  return {
    /** Who this app is signed in to its own server as, or null. */
    userId: (): string | null => entry()?.user?.id ?? null,

    /** The email address of that account, or null. */
    email: (): string | null => entry()?.user?.email ?? null,

    /** Whether there is a sign-in kept for that host, as far as can be told without asking it. */
    signedInTo: (id: string): boolean => servers.list().servers.some((s) => s.hostId === id && s.signedIn),

    /** The code of the second step. */
    async code(code: string, signal: AbortSignal): Promise<ConnectResult> {
      if (!challenge) return 'needs_sign_in';
      const answer = await servers.signInCode(challenge.name, challenge.token, code);
      if (signal.aborted) return 'failed';
      if ('user' in answer) {
        challenge = undefined;
        return 'connected';
      }
      if ('mfaRequired' in answer) return 'code_needed';
      if (answer.error === 'code') return 'wrong_code';
      if (answer.error === 'too-many') return 'too_many';
      if (answer.error !== 'expired') return 'failed';
      challenge = undefined;
      return 'needs_sign_in';
    },

    /**
     * With no account, only looks whether it is still signed in. `typed`: the person has just given the
     * account, so it is signed in to whatever is kept, and what is wrong with it is said.
     */
    async connect(host: OwnHost, account: { email: string; password: string } | null, signal: AbortSignal, typed = false): Promise<ConnectResult> {
      hostId = host.hostId;
      challenge = undefined;
      const name = `host:${host.hostId}`;
      // A managed list of servers does not keep the app off the one it hosts itself.
      servers.setOwnHost(host);
      const added = await servers.addHostedServer(host);
      if (signal.aborted) return 'failed';
      if (added.result === 'not-allowed') return 'not_allowed';
      // Another server is listed at this computer's address. It is the person's to remove.
      if (added.result === 'address-in-use') return 'address_in_use';
      if (added.result !== 'added') return 'failed';
      // At first setup only, and where none is chosen: nobody is taken off the server they are on, or put
      // back on this one after they disconnected.
      if (account && added.state.selectedOrigin === null) await servers.select(name);
      // A sign-in that still works is left as it is, whoever it is of. One that has ended is not one.
      if (!typed && entry()?.signedIn) {
        const token = await servers.getAccessToken(name).catch(() => undefined);
        if (token !== null) return token ? 'connected' : 'failed';
      }
      if (!account) return 'needs_sign_in';
      if (signal.aborted) return 'failed';
      const answer = await servers.signInDirect(name, account.email, account.password);
      if ('user' in answer) return 'connected';
      if ('mfaRequired' in answer) {
        challenge = { name, token: answer.challengeToken };
        return typed ? 'code_needed' : 'needs_sign_in';
      }
      if (answer.error === 'too-many') return 'too_many';
      // An account whose password is another: for the person to type.
      return answer.error === 'credentials' ? (typed ? 'wrong_password' : 'needs_sign_in') : 'failed';
    },
  };
}
