import path from 'node:path';
import { registerChatBroker } from '../chat-providers/registry';
import { GleanBroker } from './broker';

/**
 * Adds Glean to the chat services the main process serves (chat-providers/ipc.ts). main.ts imports
 * this file with one line; deleting that line and this folder removes Glean from the desktop app.
 */
registerChatBroker('glean', (context) => {
  const glean = new GleanBroker({
    file: path.join(context.userData, 'glean-auth.json'),
    encrypt: context.encrypt,
    decrypt: context.decrypt,
    openExternal: context.openExternal,
    ...(context.fetch ? { fetch: context.fetch } : {}),
  });
  const info = (account: { origin: string; method: string }) => ({ provider: 'glean', address: account.origin, method: account.method });
  return {
    account: async () => {
      const account = await glean.account();
      return account ? info(account) : null;
    },
    connect: async (values) => info(await glean.useToken(values.instance, values.token)),
    browse: async (values) => info(await glean.signIn(values.instance)),
    signOut: () => glean.signOut(),
    request: (id, call, body, onChunk) => glean.request(id, call, body, onChunk),
    cancel: (id) => glean.cancel(id),
  };
});
