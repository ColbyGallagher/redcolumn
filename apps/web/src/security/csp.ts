/**
 * The Content Security Policy for the app's pages, from one source. The build writes each page's
 * policy into it as a <meta> (GitHub Pages cannot send headers), so every host gets the same one.
 * Hosts that can send headers (vercel.json, checked by csp.test.ts) add what a <meta> cannot:
 * `frame-ancestors` and the other headers below. See docs/SECURITY-HARDENING.md, 2.1 and 2.4.
 */

export interface CspOptions {
  /** Microsoft sign-in and OneDrive are configured (VITE_MICROSOFT_CLIENT_ID). */
  microsoft: boolean;
  /** Dropbox is configured (VITE_DROPBOX_APP_KEY); the browser build only (src/studio/drive/dropbox.ts). */
  dropbox?: boolean;
  /** Configured redcolumn review server origins (desktop app). */
  servers?: readonly string[];
  /**
   * Time stamp servers the browser build may reach itself (VITE_TSA_URLS): https only, and only
   * useful for one that allows browsers (CORS). The desktop app reaches them from its main process.
   */
  timestampServers?: readonly string[];
  /** Relays for Live Sessions on another origin (VITE_RELAY_URLS): https, or http on this computer. */
  relays?: readonly string[];
  /**
   * Chat services the browser build calls itself with a key kept in the tab (src/chat/providers/):
   * https, or http on this computer. The build passes CHAT_DEFAULT_HOSTS plus VITE_CHAT_HOSTS.
   */
  chatHosts?: readonly string[];
}

/**
 * The chat services a browser build reaches by default: Claude, ChatGPT, OpenRouter, and Ollama
 * and LM Studio on their usual ports on this computer. The desktop app calls them from its main
 * process instead, so its policy needs none of these.
 */
export const CHAT_DEFAULT_HOSTS = ['https://api.anthropic.com', 'https://api.openai.com', 'https://openrouter.ai', 'http://localhost:11434', 'http://127.0.0.1:11434', 'http://localhost:1234', 'http://127.0.0.1:1234'];

/** The origins of the configured relays, for `connect-src` (validated as review servers are, without ws:). */
export function relayConnectSources(relays?: readonly string[]): string[] {
  return serverConnectSources(relays).filter((s) => s.startsWith('http'));
}

/**
 * Whether a host name can go into a policy as itself. URL parsing lets `*`, `;`, quotes and `$`
 * through in a host, which would widen the policy (`https://*`), add a directive, or break out of
 * the <meta> it is written into; only letters, digits, dots and hyphens (or an IPv6 address) pass.
 */
const PLAIN_HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/;

/** The https origins of the configured time stamp servers, for `connect-src`. */
export function timestampConnectSources(urls?: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of urls ?? []) {
    try {
      const url = new URL(raw.trim());
      if (url.protocol === 'https:' && !url.username && !url.password && PLAIN_HOST.test(url.hostname)) out.add(url.origin);
    } catch {
      // Not an address: left out.
    }
  }
  return [...out];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validates and expands review server origins into `connect-src` entries (both `http(s):` and
 * matching `ws(s):` origins). Only `https:` origins and loopback `http:` origins are accepted.
 */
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

/** The community library's list and packs (Tools › Takeoff › Browse Library), fetched only when asked for. */
const LIBRARY_CONNECT = ['https://raw.githubusercontent.com'];

const MICROSOFT_CONNECT = [
  'https://graph.microsoft.com',
  'https://login.microsoftonline.com',
  // OneDrive download and upload-session URLs that Graph hands back (personal and work accounts).
  'https://*.sharepoint.com',
  'https://*.1drv.com',
  'https://*.livefilestore.com',
  'https://my.microsoftpersonalcontent.com',
];

/**
 * Dropbox's API (with its token endpoint) and its content host. The sign-in page is opened in a
 * window of its own and returns to dropbox-redirect.html, so it needs no entry here.
 */
const DROPBOX_CONNECT = ['https://api.dropboxapi.com', 'https://content.dropboxapi.com'];

/** Directives in order, as `name value…`, joined with `; `. */
function join(directives: [string, string[]][]): string {
  return directives.map(([name, values]) => [name, ...values].join(' ')).join('; ');
}

/** The policy for the app itself (index.html). */
export function appCsp({ microsoft, dropbox = false, servers, timestampServers, relays, chatHosts }: CspOptions): string {
  const serverSources = serverConnectSources(servers);
  return join([
    ['default-src', ["'self'"]],
    // PDFium and Tesseract compile WebAssembly; nothing uses eval or new Function.
    ['script-src', ["'self'", "'wasm-unsafe-eval'"]],
    // Tesseract starts its worker from a blob: URL it makes itself.
    ['worker-src', ["'self'", 'blob:']],
    ['connect-src', ["'self'", ...LIBRARY_CONNECT, ...(microsoft ? MICROSOFT_CONNECT : []), ...(dropbox ? DROPBOX_CONNECT : []), ...serverSources, ...timestampConnectSources(timestampServers), ...relayConnectSources(relays), ...relayConnectSources(chatHosts)]],
    ['frame-src', ["'none'"]],
    ['img-src', ["'self'", 'blob:', 'data:']],
    ['style-src', ["'self'"]],
    ['font-src', ["'self'", 'data:']],
    ['media-src', ["'self'", 'blob:']],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    // Dialogs are forms whose submit is handled in script; nothing posts to another site.
    ['form-action', ["'self'"]],
    ['manifest-src', ["'self'"]],
    ['upgrade-insecure-requests', []],
  ]);
}

/** The pages Microsoft and Dropbox sign-in windows return to: they only hand the result back to the app. */
export function redirectCsp(): string {
  return join([
    ['default-src', ["'none'"]],
    ['script-src', ["'self'"]],
    ['connect-src', ["'self'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'none'"]],
    ['object-src', ["'none'"]],
  ]);
}

/**
 * The help (public/help/index.html, written into that file by hand and checked by csp.test.ts).
 * Its pages are built with innerHTML through the `help` Trusted Types policy only.
 */
export function helpCsp(): string {
  return join([
    ['default-src', ["'self'"]],
    ['script-src', ["'self'"]],
    ['style-src', ["'self'"]],
    ['img-src', ["'self'"]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'none'"]],
    ['require-trusted-types-for', ["'script'"]],
    ['trusted-types', ['help']],
  ]);
}

/**
 * Headers for hosts that can send them (vercel.json). A <meta> policy cannot say
 * `frame-ancestors`, so the header carries only that; the rest of the policy is in each page.
 */
export function securityHeaders(): { key: string; value: string }[] {
  return [
    { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
    { key: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=()' },
  ];
}
