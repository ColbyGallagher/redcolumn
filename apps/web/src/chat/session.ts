import { msg } from '@nb/i18n';
import { gleanOrigin } from '../../../desktop/src/gleanOrigin';
import type { DesktopGlean, GleanAccount } from '../desktop/host';
import { browserTransport } from './browserTransport';
import type { GleanTransport } from './glean';

/**
 * The Glean sign-in, wherever the app runs. In the desktop app the main process keeps the token
 * (encrypted) and makes every call. In a browser the token stays in this tab's memory only and is
 * gone on reload: it is never written to storage a page script could read later.
 */
export interface GleanSignIn {
  /** True when sign-in through Glean in the system browser is offered (desktop only). */
  readonly canBrowse: boolean;
  account(): Promise<GleanAccount | null>;
  useToken(instance: string, token: string): Promise<GleanAccount>;
  signIn(instance: string): Promise<GleanAccount>;
  signOut(): Promise<void>;
  transport(): GleanTransport;
}

let nextId = 0;

/** Glean calls through the desktop main process. Stopping a reply cancels the request there. */
export function desktopTransport(glean: DesktopGlean): GleanTransport {
  return async (path, body, onChunk, signal) => {
    signal?.throwIfAborted();
    const id = `glean-${Date.now().toString(36)}-${++nextId}`;
    const cancel = () => glean.cancel(id);
    signal?.addEventListener('abort', cancel);
    try {
      const result = await glean.request(id, path, body, (text) => {
        if (!signal?.aborted) onChunk(text);
      });
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };
}

export function desktopSignIn(glean: DesktopGlean): GleanSignIn {
  const transport = desktopTransport(glean);
  return {
    canBrowse: true,
    account: () => glean.account(),
    useToken: (instance, token) => glean.useToken(instance, token),
    signIn: (instance) => glean.signIn(instance),
    signOut: () => glean.signOut(),
    transport: () => transport,
  };
}

export function browserSignIn(fetchImpl?: typeof fetch): GleanSignIn {
  let current: { account: GleanAccount; transport: GleanTransport } | null = null;
  return {
    canBrowse: false,
    account: async () => current?.account ?? null,
    async useToken(instance, token) {
      const origin = gleanOrigin(instance);
      if (!origin) throw new Error(msg('That is not a Glean instance name or address.'));
      const transport = browserTransport(origin, token.trim(), fetchImpl);
      let status: number;
      try {
        ({ status } = await transport('agents', {}, () => undefined));
        // An instance without the Platform API: ask the older agent list instead.
        if (status === 404) ({ status } = await transport('agents/legacy', {}, () => undefined));
      } catch {
        throw new Error(msg('Glean could not be reached from the browser.'));
      }
      if (status === 401) throw new Error(msg('Glean did not accept that token.'));
      current = { account: { origin, method: 'token' }, transport };
      return current.account;
    },
    signIn: async () => {
      throw new Error(msg('Sign-in through Glean needs the desktop app.'));
    },
    signOut: async () => {
      current = null;
    },
    transport: () => {
      const transport = current?.transport;
      return transport ?? (async () => ({ status: 401, retryAfter: null }));
    },
  };
}
