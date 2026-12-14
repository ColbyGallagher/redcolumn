import fs from 'node:fs/promises';
import path from 'node:path';
import { writeAtomic } from '../atomic';
import { chatBase, chatRequest, CHAT_HOSTS, cleanKey, keyCheck, keyValues, type KeyError, type KeyProvider } from './hosts';
import type { ChatAccountInfo, ChatBroker } from './registry';

/**
 * API keys for Claude, ChatGPT and OpenAI-compatible servers, and the calls made with them. The
 * page never holds a key: it sends it once to be checked and saved, then asks for each call by
 * name (hosts.ts), and the key is only sent to the address it was saved with. Keys are saved
 * encrypted with the operating system's key store (safeStorage); where that is not available
 * they are kept in memory until the app quits, never written in plain text.
 */

interface SavedKey {
  base: string;
  key: string;
  model?: string;
}

export interface KeyBrokerDeps {
  file: string;
  encrypt: (text: string) => Buffer | null;
  decrypt: (data: Buffer) => string;
  fetch?: typeof fetch;
}

const PREFIX = 'enc:';

export class KeyBroker {
  private deps: KeyBrokerDeps;
  private saved: Partial<Record<KeyProvider, SavedKey>> | null = null;
  private requests = new Map<string, AbortController>();

  constructor(deps: KeyBrokerDeps) {
    this.deps = deps;
  }

  private get fetch() {
    return this.deps.fetch ?? fetch;
  }

  private async load(): Promise<Partial<Record<KeyProvider, SavedKey>>> {
    if (this.saved) return this.saved;
    let saved: Partial<Record<KeyProvider, SavedKey>> = {};
    try {
      const raw = await fs.readFile(this.deps.file);
      if (raw.subarray(0, PREFIX.length).toString() === PREFIX) {
        const json = JSON.parse(this.deps.decrypt(raw.subarray(PREFIX.length))) as Record<string, unknown>;
        for (const provider of Object.keys(CHAT_HOSTS) as KeyProvider[]) {
          const entry = json[provider] as Partial<SavedKey> | undefined;
          const base = chatBase(entry?.base);
          const key = cleanKey(entry?.key);
          // A saved address must still be one the table allows, or the entry is dropped.
          if (entry && base && base === entry.base && key !== null) saved[provider] = { base, key, ...(typeof entry.model === 'string' && entry.model ? { model: entry.model } : {}) };
        }
      }
    } catch {
      saved = {};
    }
    this.saved = saved;
    return saved;
  }

  private async store() {
    const json = JSON.stringify(this.saved ?? {});
    const encrypted = this.deps.encrypt(json);
    // No OS key store: the keys stay in memory only.
    if (!encrypted) return;
    await fs.mkdir(path.dirname(this.deps.file), { recursive: true });
    await writeAtomic(this.deps.file, Buffer.concat([Buffer.from(PREFIX), encrypted]), { mode: 0o600 });
  }

  /** The broker the page talks to for one service. */
  broker(provider: KeyProvider): ChatBroker {
    return {
      account: () => this.account(provider),
      connect: (values) => this.connect(provider, values),
      signOut: () => this.signOut(provider),
      request: (id, call, body, onChunk) => this.request(provider, id, call, body, onChunk),
      cancel: (id) => this.cancel(id),
    };
  }

  async account(provider: KeyProvider): Promise<ChatAccountInfo | null> {
    const saved = (await this.load())[provider];
    return saved ? info(provider, saved) : null;
  }

  /**
   * Checks the key against the service (its model list) and saves it. Refusals come back as a
   * code (hosts.ts KeyError) for the page to put in words.
   */
  async connect(provider: KeyProvider, values: Readonly<Record<string, string>>): Promise<ChatAccountInfo | { error: KeyError }> {
    const checked = keyValues(provider, values);
    if ('error' in checked) return checked;
    const { base, key, model } = checked;
    const request = chatRequest(provider, base, key, 'models', null, false)!;
    const res = await this.fetch(request.url, { method: request.method, headers: request.headers }).catch(() => null);
    await res?.body?.cancel().catch(() => undefined);
    const error = keyCheck(res ? res.status : null);
    if (error) return { error };
    const saved: SavedKey = { base, key, ...(model ? { model } : {}) };
    (await this.load())[provider] = saved;
    await this.store();
    return info(provider, saved);
  }

  async signOut(provider: KeyProvider) {
    const all = await this.load();
    delete all[provider];
    await this.store();
    if (!Object.keys(all).length) await fs.unlink(this.deps.file).catch(() => undefined);
  }

  /** One call for the page; the body streams to onChunk. 401 when there is no key saved. */
  async request(provider: KeyProvider, id: string, call: unknown, body: unknown, onChunk: (text: string) => void): Promise<{ status: number; retryAfter: string | null }> {
    const saved = (await this.load())[provider];
    if (!saved) return { status: 401, retryAfter: null };
    const request = chatRequest(provider, saved.base, saved.key, call, body, false);
    if (!request) throw new Error('That request is not allowed.');
    const controller = new AbortController();
    this.requests.get(id)?.abort();
    this.requests.set(id, controller);
    try {
      const res = await this.fetch(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}), signal: controller.signal });
      if (res.body) {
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
      return { status: res.status, retryAfter: res.headers.get('retry-after') };
    } finally {
      if (this.requests.get(id) === controller) this.requests.delete(id);
    }
  }

  cancel(id: string) {
    this.requests.get(id)?.abort();
  }
}

function info(provider: KeyProvider, saved: SavedKey): ChatAccountInfo {
  return { provider, address: saved.base, method: 'key', ...(saved.model ? { model: saved.model } : {}) };
}
