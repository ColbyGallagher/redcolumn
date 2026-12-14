import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { createChatBrokers, type ChatBrokerContext } from './registry';

/**
 * The Chat panel's calls (window.redcolumn.chat in preload.ts): sign-in, sign-out and requests to
 * the chat services, each named by its id. The main process keeps every key and token and makes
 * the calls; chunks of a reply go back to the page tagged with the request's id.
 */

export interface ChatIpcOptions {
  ipcMain: IpcMain;
  /** True for the app's own page in one of its windows (fromApp and the window list). */
  fromAppWindow: (event: IpcMainInvokeEvent | IpcMainEvent) => boolean;
  /** True when the organisation turned the AI assistant off: the chat hands the assistant's tools to the AI, so it is off too. */
  assistantOff: () => boolean;
  /** The error said when the policy turns it off. */
  turnedOff: () => Error;
  context: ChatBrokerContext;
}

/** Form values from the page: a flat object of short strings. */
function formValues(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('That request is not allowed.');
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-z]{1,20}$/.test(key) || typeof item !== 'string' || item.length > 5000) throw new Error('That request is not allowed.');
    out[key] = item;
  }
  return out;
}

export function installChatIpc({ ipcMain, fromAppWindow, assistantOff, turnedOff, context }: ChatIpcOptions) {
  const brokers = createChatBrokers(context);
  const broker = (provider: unknown) => {
    const found = typeof provider === 'string' ? brokers.get(provider) : undefined;
    if (!found) throw new Error('That chat service is not available.');
    return found;
  };
  const allowed = () => {
    if (assistantOff()) throw turnedOff();
  };
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromAppWindow(event)) throw new Error('Denied');
      return fn(...args);
    });
  };
  handle('chat:account', (provider) => (assistantOff() ? null : broker(provider).account()));
  handle('chat:connect', (provider, values) => {
    allowed();
    return broker(provider).connect(formValues(values));
  });
  handle('chat:browse', (provider, values) => {
    allowed();
    const b = broker(provider);
    if (!b.browse) throw new Error('This service has no browser sign-in.');
    return b.browse(formValues(values));
  });
  handle('chat:sign-out', (provider) => broker(provider).signOut());
  ipcMain.handle('chat:request', (event, provider, id, call, body) => {
    if (!fromAppWindow(event)) throw new Error('Denied');
    allowed();
    if (typeof id !== 'string' || id.length > 100) throw new Error('That request is not allowed.');
    const sender = event.sender;
    return broker(provider).request(id, call, body, (text) => {
      if (!sender.isDestroyed()) sender.send('chat:chunk', id, text);
    });
  });
  ipcMain.on('chat:cancel', (event, provider, id) => {
    if (!fromAppWindow(event) || typeof id !== 'string') return;
    brokers.get(String(provider))?.cancel(id);
  });
}
