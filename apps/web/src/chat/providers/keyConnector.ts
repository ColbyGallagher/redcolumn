import { msg } from '@nb/i18n';
import { chatRequest, keyCheck, keyValues, type KeyError, type KeyProvider } from '../../../../desktop/src/chat-providers/hosts';
import { desktopTransport, streamBody, type ChatAccount, type ChatConnector, type ConnectorEnv, type SignInField } from '../connector';
import type { ChatProvider, ChatTransport } from '../provider';

/**
 * A chat service signed in to with an API key (Claude, ChatGPT, an OpenAI-compatible server). In
 * the desktop app the main process keeps the key, encrypted, and makes every call
 * (apps/desktop/src/chat-providers/keys.ts). In a browser the key stays in this tab's memory only:
 * it is never written to storage, and it is gone when the tab closes or reloads.
 */

/** Calls made by the page itself, with a key kept in memory; only the calls in hosts.ts, only to `base`. */
export function browserKeyTransport(provider: KeyProvider, base: string, key: string, fetchImpl: typeof fetch = (...args) => fetch(...args)): ChatTransport {
  return async (call, body, onChunk, signal) => {
    const request = chatRequest(provider, base, key, call, body, true);
    if (!request) throw new Error('That request is not allowed.');
    const res = await fetchImpl(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}), signal });
    await streamBody(res, onChunk);
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };
}

export interface KeyConnectorOptions {
  id: KeyProvider;
  name: () => string;
  /** The sign-in fields: `key`, and `address` and `model` where the service takes them. */
  fields: () => SignInField[];
  makeProvider: (transport: ChatTransport, account: ChatAccount) => ChatProvider;
  defaultModel: (account: ChatAccount) => string;
  groups: () => { key: string; label: string }[];
}

export function keyConnector(env: ConnectorEnv, options: KeyConnectorOptions): ChatConnector {
  const { id } = options;
  const desktop = env.desktop;
  let current: { account: ChatAccount; transport: ChatTransport } | null = null;

  /** A browser checks the key on the model list itself, then keeps it for this tab. */
  const browserSignIn = async (values: Readonly<Record<string, string>>): Promise<ChatAccount> => {
    const checked = keyValues(id, values);
    if ('error' in checked) throw new Error(keyError(checked.error, options.name()));
    const { base, key, model } = checked;
    const transport = browserKeyTransport(id, base, key, env.fetch);
    const status = await transport('models', {}, () => undefined).then(
      (r) => r.status,
      () => null,
    );
    const error = keyCheck(status);
    if (error) throw new Error(keyError(error, options.name()));
    current = { account: { provider: id, address: base, method: 'key', ...(model ? { model } : {}) }, transport };
    return current.account;
  };

  return {
    id,
    get name() {
      return options.name();
    },
    methods: () => [{ id: 'key', fields: options.fields(), submit: msg('Connect') }],
    note: () =>
      desktop
        ? msg('The key is kept encrypted on this computer and is sent only to the address above. The service sees what you ask and what its tools read from the open drawings.')
        : msg('In a browser the key is kept only in this tab’s memory, until it closes or reloads. Use the desktop app to keep it.'),
    account: async () => (desktop ? desktop.account(id) : (current?.account ?? null)),
    signIn: async (_method, values) => {
      if (!desktop) return browserSignIn(values);
      const result = await desktop.connect(id, { ...values });
      if ('error' in result) throw new Error(keyError(result.error as KeyError, options.name()));
      return result;
    },
    signOut: async () => {
      if (desktop) await desktop.signOut(id);
      current = null;
    },
    provider: (account) => {
      const transport: ChatTransport = desktop ? desktopTransport(desktop, id) : (current?.transport ?? (async () => ({ status: 401, retryAfter: null })));
      return options.makeProvider(transport, account);
    },
    groups: options.groups,
    defaultModel: options.defaultModel,
  };
}

/** Why a sign-in was refused (hosts.ts KeyError), in words. */
function keyError(error: KeyError, name: string): string {
  switch (error) {
    case 'rejected':
      return msg('{name} did not accept that key.', { name });
    case 'unreachable':
      return msg('{name} could not be reached at that address.', { name });
    case 'address':
      return msg('That is not an https address, or an http address on this computer.');
    case 'noAddress':
      return msg('Type the server’s address.');
    case 'key':
      return msg('That key is not valid.');
    case 'noKey':
      return msg('Paste your API key.');
  }
}
