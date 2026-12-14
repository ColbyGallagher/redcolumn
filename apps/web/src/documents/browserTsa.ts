import { msg } from '@nb/i18n';

/**
 * Time stamps in the browser build. A browser can reach a time stamp server only if the server
 * allows it (CORS) and the page's security policy lists it; most public servers allow neither (and
 * many are http only, which an https page cannot reach). Whoever builds the web app can list servers
 * that do in VITE_TSA_URLS (src/security/csp.ts adds them to the policy): only those are used, and
 * anything else is explained. The desktop app reaches any server from its main process instead.
 */

/** The configured servers: https addresses without a user name or password, each once. */
export function browserTsaUrls(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(/[\s,]+/)) {
    if (!part) continue;
    try {
      const url = new URL(part);
      if (url.protocol === 'https:' && !url.username && !url.password && !out.includes(url.href)) out.push(url.href);
    } catch {
      // Not an address: left out.
    }
  }
  return out;
}

/** A time stamp answer is a few kilobytes; this is far more than any. */
const MAX_ANSWER = 1024 * 1024;

/**
 * POSTs a time stamp request to `url` from the browser, if it is one of `allowed`. No cookies or
 * referrer go with it, redirects are refused (a redirect could lead outside the policy), and the
 * answer is size-checked. A server that does not allow browsers fails as a network error, which is
 * explained as such: the browser does not say more.
 */
export async function browserTimestampFetch(url: string, body: Uint8Array, allowed: readonly string[], fetchFn: typeof fetch = fetch): Promise<Uint8Array> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error(msg('That time stamp server address is not valid'));
  }
  if (!allowed.includes(target.href)) {
    throw new Error(
      allowed.length
        ? msg('In the browser, time stamps come only from {servers}. Use the desktop app for other time stamp servers.', { servers: allowed.join(', ') })
        : msg('Trusted time stamps need the desktop app: browsers cannot reach time stamp servers.'),
    );
  }
  let response: Response;
  try {
    response = await fetchFn(target.href, {
      method: 'POST',
      body: body as BodyInit,
      headers: { 'content-type': 'application/timestamp-query' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      cache: 'no-store',
      mode: 'cors',
    });
  } catch {
    throw new Error(msg('{host} cannot be reached from the browser: it may not allow browsers (CORS), or the network is down. The desktop app can reach it.', { host: target.host }));
  }
  if (!response.ok) throw new Error(msg('{host} answered {status}', { host: target.host, status: String(response.status) }));
  const length = Number(response.headers.get('content-length') ?? '0');
  if (length > MAX_ANSWER) throw new Error(msg('{host} sent too much', { host: target.host }));
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_ANSWER) throw new Error(msg('{host} sent too much', { host: target.host }));
  return bytes;
}
