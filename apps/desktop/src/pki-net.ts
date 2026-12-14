import { net, type IncomingMessage, type Session } from 'electron';
import type { Answer, Transport } from './pki';

/**
 * Certificate services reached through a proxy (pki.ts, routedTransport): Electron's network stack
 * with a session of their own, whose proxy follows Preferences › Signature (the system's settings
 * by default, PAC scripts included). Redirects come back to pkiRequest, which checks each one; no
 * cookies are sent or kept. A proxy asking for a password the system does not supply is answered
 * with none, so the request fails rather than a sign-in window opening.
 */
export function electronTransport(session: Session): Transport {
  return (url, init, signal) =>
    new Promise<Answer>((resolve, reject) => {
      const request = net.request({ method: init.method, url: url.href, session, redirect: 'manual', credentials: 'omit', useSessionCookies: false, cache: 'no-store' });
      if (init.body) request.setHeader('content-type', init.type!);
      const cancel = () => request.abort();
      const stop = () => {
        cancel();
        reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
      };
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      request.on('redirect', (status, _method, location) => {
        resolve({ status, location, length: null, body: (async function* () {})(), cancel });
        cancel();
      });
      request.on('response', (response) => {
        const length = response.headers['content-length'];
        const text = Array.isArray(length) ? length[0] : length;
        resolve({ status: response.statusCode, location: null, length: text ? Number(text) : null, body: chunks(response, signal), cancel });
      });
      request.on('login', (_info, callback) => callback());
      request.on('error', reject);
      request.end(init.body ? Buffer.from(init.body) : undefined);
    });
}

/** The response's body as it arrives; fails if the request is stopped or the connection drops. */
async function* chunks(response: IncomingMessage, signal: AbortSignal): AsyncIterable<Uint8Array> {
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
  signal.addEventListener(
    'abort',
    () => {
      failure = new Error('aborted');
      poke();
    },
    { once: true },
  );
  for (;;) {
    if (queue.length) {
      yield new Uint8Array(queue.shift()!);
      continue;
    }
    if (failure) throw failure;
    if (done) return;
    await new Promise<void>((r) => (wake = r));
  }
}
