import { t } from './i18n';
import { createServer, type Server } from 'node:http';

/** A tenant is a GUID, a domain, or one of the named audiences. Nothing else goes in the URL. */
export function validTenant(tenant: string): boolean {
  return /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(tenant);
}

export class SignInClosed extends Error {
  constructor() {
    super('Sign-in was closed.');
  }
}

/** The provider sent the person back with an error other than a refusal (RFC 6749 4.1.2.1); `code` is its `error`. */
export class SignInRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super('Sign-in did not finish.');
    this.code = code;
  }
}

interface CodeListener {
  code: Promise<string>;
  redirectUri: string;
  close: (reason?: Error) => void;
}

/**
 * Listens on a loopback port for the provider's redirect (RFC 8252). Only a request that carries
 * the expected `state` ends the wait; anything else is answered 404 and ignored. `port` 0 picks any
 * free port; a port that is taken fails with EADDRINUSE.
 */
export function listenForCode(state: string, timeoutMs = 180_000, port = 0): Promise<CodeListener> {
  const codePromise = promiseWithResolvers<string>();
  let settled = false;
  return new Promise((resolve, reject) => {
    const finish = (err: Error | null, code?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      // A kept-alive connection would carry the browser's next sign-in to this closed listener.
      server.closeIdleConnections();
      if (err) codePromise.reject(err);
      else codePromise.resolve(code ?? '');
    };
    const server: Server = createServer((req, res) => {
      res.setHeader('connection', 'close');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/' || url.searchParams.get('state') !== state) {
        res.writeHead(404);
        res.end();
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>redcolumn</title><p>${escapeHtml(`${error || !code ? t('Sign-in did not finish.') : t('Sign-in complete.')} ${t('You can close this window and return to redcolumn.')}`)}</p>`);
      if (error || !code) finish(error === 'access_denied' ? new SignInClosed() : error ? new SignInRefused(error) : new Error('Sign-in did not finish.'));
      else finish(null, code);
    });
    const timer = setTimeout(() => finish(new SignInClosed()), timeoutMs);
    server.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const bound = typeof address === 'object' && address ? address.port : 0;
      resolve({
        code: codePromise.promise,
        // No path: Entra matches the registered http://127.0.0.1 with any port.
        redirectUri: `http://127.0.0.1:${bound}`,
        close: (reason) => finish(reason ?? new SignInClosed()),
      });
    });
  });
}

function promiseWithResolvers<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A listener that is closed before anyone awaits the code must not crash the main process.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** Text for the sign-in page's HTML (a translation could hold < or &). */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
