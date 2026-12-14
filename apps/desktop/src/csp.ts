/**
 * App Content Security Policy builder and index.html <meta> rewriter for the desktop app.
 * Must stay identical to `apps/web/src/security/csp.ts` (enforced by `csp.test.ts`).
 */

export interface CspOptions {
  microsoft: boolean;
  servers?: readonly string[];
}

const LIBRARY_CONNECT = ['https://raw.githubusercontent.com'];

const MICROSOFT_CONNECT = [
  'https://graph.microsoft.com',
  'https://login.microsoftonline.com',
  'https://*.sharepoint.com',
  'https://*.1drv.com',
  'https://*.livefilestore.com',
  'https://my.microsoftpersonalcontent.com',
];

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a host name can go into a policy as itself, as in the web app's csp.ts. URL parsing lets
 * `*`, `;` and quotes through in a host, which would widen the policy (`https://*`) or add a directive.
 */
const PLAIN_HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

export function serverConnectSources(servers?: readonly string[]): string[] {
  if (!servers || servers.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of servers) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.username !== '' || parsed.password !== '' || !PLAIN_HOST.test(parsed.hostname)) continue;
    if (parsed.protocol === 'https:') {
      // Allowed for any host.
    } else if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      // Plain HTTP is allowed only for local loopback development.
    } else {
      continue;
    }
    const httpOrigin = parsed.origin;
    const wsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
    for (const source of [httpOrigin, wsOrigin]) {
      if (!seen.has(source)) {
        seen.add(source);
        out.push(source);
      }
    }
  }
  return out;
}

function join(directives: [string, string[]][]): string {
  return directives.map(([name, values]) => [name, ...values].join(' ')).join('; ');
}

export function appCsp({ microsoft, servers }: CspOptions): string {
  const serverSources = serverConnectSources(servers);
  return join([
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", "'wasm-unsafe-eval'"]],
    ['worker-src', ["'self'", 'blob:']],
    ['connect-src', ["'self'", ...LIBRARY_CONNECT, ...(microsoft ? MICROSOFT_CONNECT : []), ...serverSources]],
    ['frame-src', ["'none'"]],
    ['img-src', ["'self'", 'blob:', 'data:']],
    ['style-src', ["'self'"]],
    ['font-src', ["'self'", 'data:']],
    ['media-src', ["'self'", 'blob:']],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['upgrade-insecure-requests', []],
  ]);
}

const META_CSP_RE = /(<meta\b[^>]*\bhttp-equiv=["']Content-Security-Policy["'][^>]*\bcontent=")([^"]*)("[^>]*>)/i;

/** Parses the `connect-src` token set from a CSP header/meta string. */
export function parseCspConnectSources(csp: string): Set<string> {
  for (const rawDirective of csp.split(';')) {
    const tokens = rawDirective.trim().split(/\s+/).filter(Boolean);
    if (tokens[0]?.toLowerCase() === 'connect-src') {
      return new Set(tokens.slice(1));
    }
  }
  return new Set();
}

/**
 * Rewrites the `<meta http-equiv="Content-Security-Policy" content="...">` in `index.html`
 * so configured/allowed review server origins are permitted in `connect-src`.
 * Preserves whether Microsoft sign-in was enabled in the built HTML.
 */
export function rewriteIndexCsp(html: string, servers: readonly string[]): string {
  return html.replace(META_CSP_RE, (_match, prefix: string, existing: string, suffix: string) => {
    const microsoft = parseCspConnectSources(existing).has('https://graph.microsoft.com');
    const next = appCsp({ microsoft, servers });
    return `${prefix}${next}${suffix}`;
  });
}
