import { createHash } from 'node:crypto';
import { net, session as electronSession, type IncomingMessage, type Session } from 'electron';
import type { Answer, ProxiedTransport } from './pki';

/**
 * Certificate services reached through a proxy (pki.ts, routedTransport): Electron's network stack,
 * which speaks to the proxy and signs in to it where the system can. Redirects come back to
 * pkiRequest, which checks each one; no cookies are sent or kept. A proxy asking for a password the
 * system does not supply is answered with none, so the request fails rather than a sign-in window
 * opening.
 *
 * A request is made in a session whose proxy is exactly the proxies routedTransport chose for it, in
 * order, and nothing else: no DIRECT, which Chromium would otherwise fall back to by itself (PAC
 * scripts and system settings usually end `; DIRECT`) with a resolver this code does not check.
 * When those proxies cannot be reached the request fails, and routedTransport decides whether to
 * make it itself, the checked way.
 */
export function electronTransport(sessions: ProxySessions): ProxiedTransport {
  return async (url, init, signal, via) => {
    const session = await sessions.forProxies(via);
    return new Promise<Answer>((resolve, reject) => {
      const request = net.request({ method: init.method, url: url.href, session, redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store' });
      if (init.body) request.setHeader('content-type', init.type!);
      const cancel = () => request.abort();
      const stop = () => {
        cancel();
        reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
      };
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      // Once the request has an answer or failed, stopping is the body's business (chunks) or over.
      const settled = () => signal.removeEventListener('abort', stop);
      request.on('redirect', (status, _method, location) => {
        settled();
        resolve({ status, location, length: null, body: (async function* () {})(), cancel });
        cancel();
      });
      request.on('response', (response) => {
        settled();
        const length = response.headers['content-length'];
        const text = Array.isArray(length) ? length[0] : length;
        resolve({ status: response.statusCode, location: null, length: text ? Number(text) : null, body: chunks(response, signal, cancel), cancel });
      });
      request.on('login', (_info, callback) => callback());
      request.on('error', (err) => {
        settled();
        reject(err);
      });
      request.end(init.body ? Buffer.from(init.body) : undefined);
    });
  };
}

/** At most this many different proxy lists (a PAC script rarely names more than a few). */
const MAX_PROXY_SESSIONS = 32;

/**
 * Sessions with a fixed proxy list, one per list (a session has one proxy setting, shared by every
 * request in it, so requests with different lists need different sessions). Kept in memory only.
 */
export class ProxySessions {
  private readonly made = new Map<string, Promise<Session>>();

  forProxies(via: readonly string[]): Promise<Session> {
    const rules = via.join(',');
    let made = this.made.get(rules);
    if (!made) {
      if (this.made.size >= MAX_PROXY_SESSIONS) return Promise.reject(Object.assign(new Error('too many proxy lists'), { code: 'EPROXY' }));
      const session = electronSession.fromPartition(`redcolumn-pki-via-${createHash('sha256').update(rules).digest('hex').slice(0, 24)}`);
      made = session.setProxy({ mode: 'fixed_servers', proxyRules: rules }).then(() => session);
      // A failed setup is tried again next time.
      made.catch(() => this.made.delete(rules));
      this.made.set(rules, made);
    }
    return made;
  }

  /** Drops every open connection (the settings changed). */
  async closeAllConnections(): Promise<void> {
    const sessions = await Promise.allSettled([...this.made.values()]);
    await Promise.all(sessions.map((s) => (s.status === 'fulfilled' ? s.value.closeAllConnections() : undefined)));
  }
}

/** The response's body as it arrives; fails if the request is stopped or the connection drops. */
async function* chunks(response: IncomingMessage, signal: AbortSignal, cancel: () => void): AsyncIterable<Uint8Array> {
  const queue: Buffer[] = [];
  let done = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  const poke = () => {
    wake?.();
    wake = null;
  };
  response.on('data', (chunk: Buffer) => {
    queue.push(chunk);
    poke();
  });
  response.on('end', () => {
    done = true;
    poke();
  });
  response.on('error', (err: Error) => {
    failure = err;
    poke();
  });
  response.on('aborted', () => {
    failure = new Error('aborted');
    poke();
  });
  const onAbort = () => {
    failure = new Error('aborted');
    cancel();
    poke();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (queue.length) {
        yield new Uint8Array(queue.shift()!);
        continue;
      }
      if (failure) throw failure;
      if (done) return;
      await new Promise<void>((r) => (wake = r));
    }
  } finally {
    // Finished, failed or given up on: the deadline's signal no longer holds this request.
    signal.removeEventListener('abort', onAbort);
  }
}
