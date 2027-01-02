import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { saveError } from './atomic';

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
  // Site-local (deprecated, still routed on some networks), discard-only, Teredo (a tunnel to any
  // address) and NAT64 for local use (RFC 8215): nothing a public service is reached through.
  ['fec0::', 10, ALWAYS_BLOCKED],
  ['100::', 64, ALWAYS_BLOCKED],
  ['2001::', 32, ALWAYS_BLOCKED],
  ['64:ff9b:1::', 48, ALWAYS_BLOCKED],
] as const)
  list.addSubnet(net6, prefix, 'ipv6');

/** An IPv6 address as its eight 16-bit groups (`::` and a dotted IPv4 tail expanded), or null if it is not one. */
function ipv6Groups(ip: string): number[] | null {
  if (net.isIP(ip) !== 6 || ip.includes('%')) return null;
  let text = ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = [1, 2, 3, 4].map((k) => Number(dotted[k]));
    text = `${text.slice(0, dotted.index)}${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * An address on this computer or the local network. An IPv4 address carried inside IPv6 is checked
 * as that IPv4 address, in whatever way it is written: IPv4-compatible (`::/96`), mapped
 * (`::ffff:0:0/96`), translated (`::ffff:0:0:0/96`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`).
 * `allowPrivate`: a company server the person listed, which may be on a private address.
 */
export function isBlockedAddress(address: string, allowPrivate = false): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const check = (a: string, family: 'ipv4' | 'ipv6') => ALWAYS_BLOCKED.check(a, family) || (!allowPrivate && PRIVATE.check(a, family));
  const family = net.isIP(ip);
  if (family === 4) return check(ip, 'ipv4');
  const g = ipv6Groups(ip);
  if (family !== 6 || !g) return true;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  const v4 = (a: number, b: number) => check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, 'ipv4');
  if (zeros(0, 5) && (g[5] === 0 || g[5] === 0xffff)) return v4(g[6]!, g[7]!);
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6]!, g[7]!);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(g[6]!, g[7]!);
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!);
  return check(g.map((x) => x.toString(16)).join(':'), 'ipv6');
}

/** A host as `new URL` writes it, for comparing: lower case, no brackets, no trailing dots. */
function normaliseHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/** `localhost` and `*.localhost`: browsers and resolvers send these to this computer whatever DNS says. */
export function isLocalName(host: string): boolean {
  const h = normaliseHost(host);
  return h === 'localhost' || h.endsWith('.localhost');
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

/** `raw` (against `base`, for a redirect's Location) as an address certificate services may be fetched from. */
function checkUrl(raw: string, internal: readonly string[], base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new Error('That certificate service address is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Certificate services are reached over http or https only.');
  if (url.username || url.password) throw new Error('That certificate service address is not allowed.');
  const host = normaliseHost(url.hostname);
  const refused = new Error('Certificate services on this computer or the local network are not allowed.');
  // These names mean this computer wherever DNS (or a proxy) says otherwise, so they are refused by name,
  // never left to a lookup: this computer may not resolve them, and a proxy may resolve them to its own.
  if (isLocalName(host)) throw refused;
  // A literal address is never looked up, so it is checked here; names are checked as they resolve.
  if (net.isIP(host) && isBlockedAddress(host, isInternalHost(host, internal))) throw refused;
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
      const next = checkUrl(answer.location, internal, url);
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
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
const HOST_PATTERN = new RegExp(`^(?:\\*\\.)?${LABEL}(?:\\.${LABEL})*$`, 'i');
const SERVER_SCHEME = /^(?:https?|socks[45]):\/\//;
const MAX_INTERNAL = 50;
const MAX_SERVER = 300;
const MAX_PAC = 2048;

/** A proxy's `name`, `name:port`, `[ipv6]` or `[ipv6]:port` (port 1 to 65535) as Chromium reads it; null if it is not one. */
function proxyHostPort(text: string): string | null {
  const m = /^(?:\[([^\]]*)\]|([^:[\]]+))(?::(\d{1,5}))?$/.exec(text);
  if (!m) return null;
  const port = m[3] === undefined ? undefined : Number(m[3]);
  if (port !== undefined && (port < 1 || port > 65535)) return null;
  const literal = m[1];
  if (literal !== undefined ? net.isIP(literal) !== 6 || literal.includes('%') : !HOST_NAME.test(m[2]!)) return null;
  const host = literal !== undefined ? `[${literal}]` : m[2]!;
  return port === undefined ? host : `${host}:${port}`;
}

/** Checks settings from the page; throws a sentence for the person when something is not valid. */
export function parsePkiNetwork(raw: unknown): PkiNetwork {
  const r = (raw ?? {}) as Record<string, unknown>;
  const proxy = r.proxy;
  if (proxy !== 'system' && proxy !== 'direct' && proxy !== 'fixed' && proxy !== 'pac') throw new Error('Choose how to reach certificate services.');
  const server = typeof r.server === 'string' ? r.server.trim() : '';
  const pac = typeof r.pac === 'string' ? r.pac.trim() : '';
  if (proxy === 'fixed' && (server.length > MAX_SERVER || proxyHostPort(server.slice(SERVER_SCHEME.exec(server)?.[0].length ?? 0)) === null)) throw new Error('Type the proxy server as name:port, for example proxy.example.com:8080.');
  let script = '';
  if (proxy === 'pac') {
    let url: URL | null = null;
    try {
      if (pac.length > MAX_PAC || /[\u0000-\u001f\u007f]/.test(pac)) throw new Error('not an address');
      url = new URL(pac);
    } catch {
      // Reported below.
    }
    // The script is fetched by Chromium, not through the checks above: never from this computer or a link-local address.
    const host = url ? normaliseHost(url.hostname) : '';
    if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || isLocalName(host) || (net.isIP(host) !== 0 && isBlockedAddress(host, true))) throw new Error('Type the configuration script’s http or https address.');
    // As the URL reads it (a tab or a line break inside is dropped by it), so what is stored is what is fetched.
    script = url.href;
  }
  const list = Array.isArray(r.internal) ? r.internal : [];
  if (list.length > MAX_INTERNAL) throw new Error(`List at most ${MAX_INTERNAL} company servers.`);
  const internal: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const notAName = () => new Error(`“${item.trim().slice(0, 80)}” is not a server name.`);
    if (item.length > MAX_SERVER) throw notAName();
    let host = item.trim().toLowerCase();
    if (!host) continue;
    const bracketed = host.startsWith('[') && host.endsWith(']');
    const bare = bracketed ? host.slice(1, -1) : host;
    const family = net.isIP(bare);
    if (bracketed ? family !== 6 : family === 0 && !HOST_PATTERN.test(host)) throw notAName();
    if (isLocalName(host)) throw notAName();
    if (family === 6) {
      // The way `new URL` writes it, which is what a request's host is compared with.
      try {
        host = new URL(`http://[${bare}]/`).hostname.slice(1, -1);
      } catch {
        throw notAName();
      }
    } else if (family === 4) host = bare;
    if (family !== 0 && isBlockedAddress(host, true)) throw new Error(`“${host}” is on this computer, not the company network.`);
    if (!internal.includes(host)) internal.push(host);
  }
  return { proxy, server: proxy === 'fixed' ? server : '', pac: script, internal };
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
  const h = normaliseHost(host);
  return patterns.some((p) => {
    if (!p.startsWith('*.')) return h === p;
    const suffix = p.slice(1);
    return h.length > suffix.length && h.endsWith(suffix) && !h.slice(0, -suffix.length).endsWith('.');
  });
}

/**
 * Reads a proxy answer (`PROXY a:1; SOCKS5 b:2; DIRECT`, as Session.resolveProxy gives it): each
 * entry is `'direct'` or one proxy as Chromium's proxy rules write it (`http://a:1`, `socks5://b:2`).
 * An entry that is not well formed is dropped, so nothing in the answer can add a rule of its own.
 */
export function parseProxyList(answer: string): string[] {
  const list: string[] = [];
  for (const entry of answer.split(';')) {
    const word = entry.trim();
    if (/^DIRECT$/i.test(word)) {
      list.push('direct');
      continue;
    }
    const m = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+(\S+)$/i.exec(word);
    const hostPort = m ? proxyHostPort(m[2]!) : null;
    if (!m || !hostPort) continue;
    const scheme = { proxy: 'http', http: 'http', https: 'https', socks: 'socks4', socks4: 'socks4', socks5: 'socks5' }[m[1]!.toLowerCase()];
    list.push(`${scheme}://${hostPort}`);
  }
  return list;
}

/** A request through the proxies `via` (Chromium proxy rules, in order, never `direct`). */
export type ProxiedTransport = (url: URL, init: Parameters<Transport>[1], signal: AbortSignal, via: readonly string[]) => Promise<Answer>;

/**
 * Chooses the way for each request: `resolveProxy` (Electron's Session.resolveProxy, which follows
 * the system settings, a PAC script or the proxy set in Preferences) names the proxies for the
 * address. With none (`DIRECT`), the request is made here with the checked lookup; through a proxy
 * it goes through `proxied` (Electron's network stack, which speaks to the proxy and signs in to it
 * where the system can), after the name is checked as far as this computer can resolve it. A name
 * this computer cannot resolve is left to the proxy: outside names often resolve only there.
 *
 * A PAC script or the system usually answers `PROXY a:8080; DIRECT`: the proxy, and if it cannot be
 * reached, no proxy. Chromium would make that direct connection with its own resolver, which this
 * code cannot check (a name could resolve to a public address here and to this computer there). So
 * `proxied` is given only the proxies, with nothing to fall back to, and when they all fail and
 * the answer allowed DIRECT, the request is made here, the checked way, as a `DIRECT` answer is.
 * Without DIRECT in the answer, a proxy that cannot be reached fails the request.
 */
export function routedTransport(opts: { internal: () => readonly string[]; resolveProxy: (url: string) => Promise<string>; proxied: ProxiedTransport; resolve?: Resolve; direct?: (lookup: net.LookupFunction) => Transport }): Transport {
  const resolve = opts.resolve ?? systemResolve;
  const direct = opts.direct ?? nodeTransport;
  return async (url, init, signal) => {
    const host = normaliseHost(url.hostname);
    const blocked = () => Object.assign(new Error(`${url.hostname} is on this computer or the local network`), { code: 'EBLOCKED' });
    if (isLocalName(host)) throw blocked();
    const internal = isInternalHost(host, opts.internal());
    const answer = (await opts.resolveProxy(url.href)).trim();
    const list = answer ? parseProxyList(answer) : ['direct'];
    if (list[0] === 'direct') return direct(safeLookup(resolve, internal))(url, init, signal);
    const via = list.filter((way) => way !== 'direct');
    if (!via.length) throw Object.assign(new Error('The proxy for this address is not one that can be used'), { code: 'EPROXY' });
    if (!net.isIP(host)) {
      let addresses: { address: string }[] = [];
      try {
        addresses = await resolve(host);
      } catch {
        // Not known here: the proxy resolves it.
      }
      if (addresses.some((a) => isBlockedAddress(a.address, internal))) throw blocked();
    }
    try {
      return await opts.proxied(url, init, signal, via);
    } catch (err) {
      if (!list.includes('direct') || signal.aborted || (err as { code?: string }).code === 'EBLOCKED') throw err;
    }
    return direct(safeLookup(resolve, internal))(url, init, signal);
  };
}

/**
 * The company-network settings in force: what a request is checked against, and how a change is
 * made. A change is applied (`apply`: the proxy, and the connections already open) and then saved
 * (`save`); the settings in force change only when both succeeded, and a failed save puts the
 * proxy back. Changes run one at a time. A failed save reaches the page as a sentence naming the
 * file, never the folder it is in.
 */
export function pkiNetworkStore(opts: { initial: PkiNetwork; file: string; apply: (n: PkiNetwork) => Promise<void>; save: (json: string) => Promise<void> }) {
  let current = opts.initial;
  let queue: Promise<unknown> = Promise.resolve();
  const update = async (raw: unknown): Promise<PkiNetwork> => {
    const next = parsePkiNetwork(raw);
    const previous = current;
    const restore = () => opts.apply(previous).catch(() => undefined);
    try {
      await opts.apply(next);
    } catch (err) {
      await restore();
      throw err;
    }
    try {
      await opts.save(JSON.stringify(next));
    } catch (err) {
      await restore();
      // Node's message names the temporary file in the folder, so only its code is passed on.
      const code = (err as { code?: string } | null)?.code;
      throw saveError(Object.assign(new Error(code ?? 'an unexpected error'), { code }), opts.file);
    }
    current = next;
    return next;
  };
  return {
    get: () => current,
    set(raw: unknown): Promise<PkiNetwork> {
      const run = queue.then(() => update(raw));
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
