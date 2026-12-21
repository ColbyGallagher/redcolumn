import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Certificate services for digital signatures (time stamp servers, OCSP responders, revocation
 * lists, CA certificates), fetched by the main process: the page's Content Security Policy only
 * lets it reach its own origin, and most of these services do not allow browsers (CORS) anyway.
 *
 * The address comes from Preferences or from a certificate inside a PDF from anyone, so the request
 * is kept to what these services need: http(s), a GET or a POST of a time stamp or OCSP request,
 * no cookies, and a bounded answer. It never reaches this computer or the local network (the local
 * assistant listens on loopback; routers and cloud metadata services on private addresses): the
 * name is resolved here, every address it resolves to is checked, and the connection is made to
 * the checked address, so a name cannot resolve one way for the check and another for the request.
 *
 * Company networks (PkiNetwork, set in Preferences › Signature): a request goes through the proxy
 * the system names for it (its settings or automatic configuration script), or the one set in
 * Preferences, using Electron's network stack; a request with no proxy is made directly, as above.
 * Servers on the company's own network are reached only when the person lists their names: those
 * may be on private addresses, never on this computer or a link-local (cloud metadata) address.
 */

const POST_TYPES = new Set(['application/timestamp-query', 'application/ocsp-request']);
/** Revocation lists can be large; time stamps and OCSP answers are a few kilobytes. */
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_BODY = 64 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

/** Loopback, link-local (cloud metadata), multicast and reserved addresses: never reached. */
const ALWAYS_BLOCKED = new net.BlockList();
/** Private and shared (CGNAT) addresses: reached only for a company server the person listed. */
const PRIVATE = new net.BlockList();
for (const [net4, prefix, list] of [
  ['0.0.0.0', 8, ALWAYS_BLOCKED],
  ['10.0.0.0', 8, PRIVATE],
  ['100.64.0.0', 10, PRIVATE],
  ['127.0.0.0', 8, ALWAYS_BLOCKED],
  ['169.254.0.0', 16, ALWAYS_BLOCKED],
  ['172.16.0.0', 12, PRIVATE],
  ['192.0.0.0', 24, ALWAYS_BLOCKED],
  ['192.168.0.0', 16, PRIVATE],
  ['198.18.0.0', 15, ALWAYS_BLOCKED],
  ['224.0.0.0', 4, ALWAYS_BLOCKED],
  ['240.0.0.0', 4, ALWAYS_BLOCKED],
] as const)
  list.addSubnet(net4, prefix, 'ipv4');
for (const [net6, prefix, list] of [
  ['::', 128, ALWAYS_BLOCKED],
  ['::1', 128, ALWAYS_BLOCKED],
  ['fc00::', 7, PRIVATE],
  ['fe80::', 10, ALWAYS_BLOCKED],
  ['ff00::', 8, ALWAYS_BLOCKED],
] as const)
  list.addSubnet(net6, prefix, 'ipv6');

/**
 * An address on this computer or the local network. IPv4-mapped IPv6 is checked as IPv4.
 * `allowPrivate`: a company server the person listed, which may be on a private address.
 */
export function isBlockedAddress(address: string, allowPrivate = false): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const check = (a: string, family: 'ipv4' | 'ipv6') => ALWAYS_BLOCKED.check(a, family) || (!allowPrivate && PRIVATE.check(a, family));
  const family = net.isIP(ip);
  if (family === 4) return check(ip, 'ipv4');
  if (family !== 6) return true;
  // An IPv4 address inside IPv6: mapped (::ffff:), IPv4-compatible (::) or NAT64's (64:ff9b::), which reach that address.
  const mapped = /^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return check(mapped[1]!, 'ipv4');
  // URL writes these in hex (::ffff:7f00:1); turn it back into dotted form.
  const hex = /^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (hex) {
    const [a, b] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
    return check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, 'ipv4');
  }
  return check(ip, 'ipv6');
}

export type Resolve = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolve: Resolve = (host) => dns.promises.lookup(host, { all: true, verbatim: true });

/** A `lookup` for http(s).request that refuses a name if any address it resolves to is blocked. */
export function safeLookup(resolve: Resolve = systemResolve, allowPrivate = false): net.LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const err = (message: string) => Object.assign(new Error(message), { code: 'EBLOCKED' });
        if (!addresses.length) return callback(err(`${hostname} has no address`), '', 4);
        if (addresses.some((a) => isBlockedAddress(a.address, allowPrivate))) return callback(err(`${hostname} is on this computer or the local network`), '', 4);
        if ((options as dns.LookupOptions).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addresses);
        callback(null, addresses[0]!.address, addresses[0]!.family);
      },
      (error: Error) => callback(Object.assign(error, { code: (error as { code?: string }).code ?? 'ENOTFOUND' }), '', 4),
    );
  };
}

/** One HTTP exchange: the status, the redirect target, the stated length and the body as it arrives. */
export interface Answer {
  status: number;
  location: string | null;
  length: number | null;
  body: AsyncIterable<Uint8Array>;
  /** Stops reading and closes the connection. */
  cancel(): void;
}

export type Transport = (url: URL, init: { method: 'GET' | 'POST'; body?: Uint8Array; type?: string }, signal: AbortSignal) => Promise<Answer>;

/** The default transport: node's http(s) with the checked lookup, no proxy, no cookies, no pooling. */
export function nodeTransport(lookup: net.LookupFunction = safeLookup()): Transport {
  return (url, init, signal) =>
    new Promise<Answer>((resolve, reject) => {
      const send = url.protocol === 'https:' ? https.request : http.request;
      const req = send(url, { method: init.method, lookup, agent: false, signal, headers: init.body ? { 'content-type': init.type!, 'content-length': String(init.body.byteLength) } : {} }, (res) =>
        resolve({
          status: res.statusCode ?? 0,
          location: typeof res.headers.location === 'string' ? res.headers.location : null,
          length: res.headers['content-length'] ? Number(res.headers['content-length']) : null,
          body: res,
          cancel: () => res.destroy(),
        }),
      );
      req.on('error', reject);
      req.end(init.body ? Buffer.from(init.body) : undefined);
    });
}

function checkUrl(raw: string, internal: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('That certificate service address is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Certificate services are reached over http or https only.');
  if (url.username || url.password) throw new Error('That certificate service address is not allowed.');
  // A literal address is never looked up, so it is checked here; names are checked as they resolve.
  if (net.isIP(url.hostname.replace(/^\[|\]$/g, '')) && isBlockedAddress(url.hostname, isInternalHost(url.hostname, internal))) throw new Error('Certificate services on this computer or the local network are not allowed.');
  return url;
}

/**
 * Fetches `url` (POSTing `body` as `type` when given) and returns the answer's bytes. `internal`:
 * the company servers the person listed (PkiNetwork), whose literal private addresses are allowed.
 */
export async function pkiRequest(rawUrl: unknown, body: unknown, type: unknown, transport: Transport = nodeTransport(), internal: readonly string[] = []): Promise<Uint8Array> {
  if (typeof rawUrl !== 'string') throw new Error('That certificate service address is not valid.');
  let url = checkUrl(rawUrl, internal);
  let init: Parameters<Transport>[1];
  if (body === undefined || body === null) {
    init = { method: 'GET' };
  } else {
    if (!(body instanceof Uint8Array) || body.byteLength > MAX_BODY) throw new Error('That request is not allowed.');
    if (typeof type !== 'string' || !POST_TYPES.has(type)) throw new Error('That request is not allowed.');
    init = { method: 'POST', body, type };
  }
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const failed = (host: string, err: unknown) => {
    if (signal.aborted) return new Error(`${host} did not answer in time`);
    if ((err as { code?: string }).code === 'EBLOCKED') return new Error((err as Error).message);
    return new Error(`${host} cannot be reached`);
  };
  for (let hop = 0; ; hop++) {
    let answer: Answer;
    try {
      answer = await transport(url, init, signal);
    } catch (err) {
      throw failed(url.host, err);
    }
    if (answer.status >= 300 && answer.status < 400 && answer.location) {
      answer.cancel();
      if (hop >= MAX_REDIRECTS) throw new Error(`${url.host} redirected too many times`);
      const next = checkUrl(new URL(answer.location, url).href, internal);
      if (url.protocol === 'https:' && next.protocol === 'http:') throw new Error(`${url.host} redirected from https to http`);
      // As fetch does: 301, 302 and 303 continue as a GET without the body; 307 and 308 repeat the POST.
      if (answer.status === 301 || answer.status === 302 || answer.status === 303) init = { method: 'GET' };
      url = next;
      continue;
    }
    if (answer.status < 200 || answer.status >= 300) {
      answer.cancel();
      throw new Error(`${url.host} answered ${answer.status}`);
    }
    if (answer.length !== null && answer.length > MAX_BYTES) {
      answer.cancel();
      throw new Error(`${url.host} sent too much`);
    }
    // Counted as it arrives: an answer without a length (chunked) is stopped once it passes the cap.
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of answer.body) {
        total += chunk.byteLength;
        if (total > MAX_BYTES) {
          answer.cancel();
          throw Object.assign(new Error(`${url.host} sent too much`), { code: 'ETOOBIG' });
        }
        chunks.push(chunk);
      }
    } catch (err) {
      if ((err as { code?: string }).code === 'ETOOBIG') throw new Error((err as Error).message);
      throw failed(url.host, err);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.byteLength;
    }
    return out;
  }
}

// --- Company networks -----------------------------------------------------------------------------

/**
 * How certificate services are reached (Preferences › Signature): through the system's proxy
 * settings (the default), with no proxy, through a proxy server, or through an automatic proxy
 * configuration (PAC) script; and which servers are on the company's own network.
 */
export interface PkiNetwork {
  proxy: 'system' | 'direct' | 'fixed' | 'pac';
  /** `host:port`, optionally with a scheme (http, https, socks4, socks5), for `fixed`. */
  server: string;
  /** The PAC script's http(s) address, for `pac`. */
  pac: string;
  /** Host names (or `*.example.com`) on the company network, which may be on private addresses. */
  internal: string[];
}

export const DEFAULT_NETWORK: PkiNetwork = { proxy: 'system', server: '', pac: '', internal: [] };

const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const PROXY_SERVER = new RegExp(`^(?:(?:https?|socks[45])://)?(?:${LABEL}(?:\\.${LABEL})*|\\[[0-9A-Fa-f:.]+\\])(?::\\d{1,5})?$`);
const HOST_PATTERN = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*$`, 'i');
const MAX_INTERNAL = 50;
const MAX_SERVER = 300;
const MAX_PAC = 2048;

/** Checks settings from the page; throws a sentence for the person when something is not valid. */
export function parsePkiNetwork(raw: unknown): PkiNetwork {
  const r = (raw ?? {}) as Record<string, unknown>;
  const proxy = r.proxy;
  if (proxy !== 'system' && proxy !== 'direct' && proxy !== 'fixed' && proxy !== 'pac') throw new Error('Choose how to reach certificate services.');
  const server = typeof r.server === 'string' ? r.server.trim() : '';
  const pac = typeof r.pac === 'string' ? r.pac.trim() : '';
  if (proxy === 'fixed' && (server.length > MAX_SERVER || !PROXY_SERVER.test(server))) throw new Error('Type the proxy server as name:port, for example proxy.example.com:8080.');
  if (proxy === 'pac') {
    let url: URL | null = null;
    try {
      if (pac.length > MAX_PAC) throw new Error('too long');
      url = new URL(pac);
    } catch {
      // Reported below.
    }
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) throw new Error('Type the configuration script’s http or https address.');
  }
  const list = Array.isArray(r.internal) ? r.internal : [];
  if (list.length > MAX_INTERNAL) throw new Error(`List at most ${MAX_INTERNAL} company servers.`);
  const internal: string[] = [];
  for (const item of list) {
    const host = typeof item === 'string' && item.length <= 300 ? item.trim().toLowerCase() : '';
    if (!host) continue;
    const literal = net.isIP(host) !== 0;
    if ((!literal && !HOST_PATTERN.test(host)) || host === 'localhost' || host.endsWith('.localhost')) throw new Error(`“${host.slice(0, 80)}” is not a server name.`);
    if (literal && isBlockedAddress(host, true)) throw new Error(`“${host}” is on this computer, not the company network.`);
    if (!internal.includes(host)) internal.push(host);
  }
  return { proxy, server: proxy === 'fixed' ? server : '', pac: proxy === 'pac' ? pac : '', internal };
}

/** The settings as Electron's Session.setProxy configuration. */
export function proxyConfig(n: PkiNetwork): { mode: 'system' } | { mode: 'direct' } | { mode: 'fixed_servers'; proxyRules: string } | { mode: 'pac_script'; pacScript: string } {
  if (n.proxy === 'direct') return { mode: 'direct' };
  if (n.proxy === 'fixed') return { mode: 'fixed_servers', proxyRules: n.server };
  if (n.proxy === 'pac') return { mode: 'pac_script', pacScript: n.pac };
  return { mode: 'system' };
}

/** `host` is one of the listed company servers (`*.example.com` covers its subdomains, not itself). */
export function isInternalHost(host: string, patterns: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) : h === p));
}

/**
 * Chooses the way for each request: `resolveProxy` (Electron's Session.resolveProxy, which follows
 * the system settings, a PAC script or the proxy set in Preferences) names the proxy for the
 * address. With none (`DIRECT`), the request is made here with the checked lookup; through a proxy
 * it goes through `proxied` (Electron's network stack, which speaks to the proxy and signs in to it
 * where the system can), after the name is checked as far as this computer can resolve it. A name
 * this computer cannot resolve is left to the proxy: outside names often resolve only there.
 */
export function routedTransport(opts: { internal: () => readonly string[]; resolveProxy: (url: string) => Promise<string>; proxied: Transport; resolve?: Resolve; direct?: (lookup: net.LookupFunction) => Transport }): Transport {
  const resolve = opts.resolve ?? systemResolve;
  const direct = opts.direct ?? nodeTransport;
  return async (url, init, signal) => {
    const internal = isInternalHost(url.hostname, opts.internal());
    const first = (await opts.resolveProxy(url.href)).split(';')[0]!.trim();
    if (!first || /^DIRECT$/i.test(first)) return direct(safeLookup(resolve, internal))(url, init, signal);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!net.isIP(host)) {
      let addresses: { address: string }[] = [];
      try {
        addresses = await resolve(host);
      } catch {
        // Not known here: the proxy resolves it.
      }
      if (addresses.some((a) => isBlockedAddress(a.address, internal))) throw Object.assign(new Error(`${url.hostname} is on this computer or the local network`), { code: 'EBLOCKED' });
    }
    return opts.proxied(url, init, signal);
  };
}
