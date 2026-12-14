/**
 * Where a Glean instance's API is, from what the person typed. No imports: the web app's Chat panel
 * uses it too (apps/web/src/chat/session.ts), so both sides agree on the address.
 */

export const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The Glean instance's API origin from what the person typed: an instance name (`acme` becomes
 * https://acme-be.glean.com, Glean's documented form), a host, or an https URL. Plain http only for
 * this computer (a test server). Null when it is none of these.
 */
export function gleanOrigin(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text) return null;
  if (/^[a-z0-9][a-z0-9-]{0,62}$/i.test(text)) return `https://${text.toLowerCase().replace(/-be$/, '')}-be.glean.com`;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.origin;
  return null;
}
