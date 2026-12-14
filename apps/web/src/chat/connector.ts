import type { ChatAccount, DesktopChat } from '../desktop/host';
import type { ChatProvider, ChatTransport } from './provider';

export type { ChatAccount };

/** One field of a sign-in form. Labels are built when the form renders (msg). */
export interface SignInField {
  id: string;
  label: string;
  /** A key or token: a password field, never remembered. */
  secret?: boolean;
  optional?: boolean;
  placeholder?: string;
  /** Kept in this browser for next time (an address, a model; never a secret). */
  remember?: boolean;
}

/** A way to sign in: its fields and its button. A service may offer more than one. */
export interface SignInMethod {
  id: string;
  fields: SignInField[];
  /** The submit button. */
  submit: string;
  /** The submit button while it works. */
  busy?: string;
  /** The link that switches to this method from another. */
  switchLabel?: string;
}

/**
 * A chat service as the Chat panel sees it: how to sign in, the account, and the provider that
 * sends messages. The tool dispatcher and the chat's policy are shared; a connector only talks
 * to its service.
 */
export interface ChatConnector {
  readonly id: string;
  /** The service's name, shown in the menu and in messages ("Claude is busy"). A brand name: not translated. */
  readonly name: string;
  methods(): SignInMethod[];
  /** Where the sign-in is kept, said under the form. */
  note(): string;
  account(): Promise<ChatAccount | null>;
  signIn(method: string, values: Readonly<Record<string, string>>): Promise<ChatAccount>;
  signOut(): Promise<void>;
  provider(account: ChatAccount): ChatProvider;
  /** Group headings for the model menu, in order. */
  groups(): { key: string; label: string }[];
  /** The model picked when none was picked before (or the picked one is gone). */
  defaultModel(account: ChatAccount): string;
}

/** Where the app runs: the desktop main process's chat services, or null in a browser. */
export interface ConnectorEnv {
  desktop: DesktopChat | null;
  fetch?: typeof fetch;
}

let nextId = 0;

/** Calls through the desktop main process, which holds the key. Stopping a reply cancels the request there. */
export function desktopTransport(chat: DesktopChat, provider: string): ChatTransport {
  return async (call, body, onChunk, signal) => {
    signal?.throwIfAborted();
    const id = `${provider}-${Date.now().toString(36)}-${++nextId}`;
    const cancel = () => chat.cancel(provider, id);
    signal?.addEventListener('abort', cancel);
    try {
      const result = await chat.request(provider, id, call, body, (text) => {
        if (!signal?.aborted) onChunk(text);
      });
      signal?.throwIfAborted();
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };
}

/** Reads a fetch response's body into `onChunk` as it arrives. */
export async function streamBody(res: Response, onChunk: (text: string) => void) {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    if (text) onChunk(text);
  }
  const rest = decoder.decode();
  if (rest) onChunk(rest);
}
