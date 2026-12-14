/**
 * Where a Glean instance's API is, and the calls the app makes to it. No imports: the web app's
 * Chat panel uses it too (apps/web/src/chat/), so both sides agree on the address and the paths.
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

/**
 * The Glean calls the app makes, by name, and their paths on the instance: chat, the custom agents
 * from the Platform API (`/api/agents/search`), and the older Client API agent list it replaces
 * (deprecated 2026-08-25, removal 2027-04-15), kept for instances that predate the new one, and
 * uploading a picture for chat (multipart/form-data, `files`), which a chat message then names in
 * `uploadedFileIds`.
 */
export const GLEAN_API = {
  chat: '/rest/api/v1/chat',
  agents: '/api/agents/search',
  'agents/legacy': '/rest/api/v1/agents/search',
  files: '/rest/api/v1/uploadchatfiles',
} as const;
export type GleanPath = keyof typeof GLEAN_API;

export function isGleanPath(value: unknown): value is GleanPath {
  return typeof value === 'string' && Object.hasOwn(GLEAN_API, value);
}

/** A picture uploaded for chat: what the page sends for the `files` call, base64. */
export interface GleanUpload {
  name: string;
  mimeType: string;
  data: string;
}

/** Pictures only, at most this many per call and this big each (bytes, before base64). */
export const MAX_UPLOADS = 4;
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/** The uploads in a `files` request body, checked; null when it is not one. */
export function gleanUploads(body: unknown): GleanUpload[] | null {
  const files = body && typeof body === 'object' && !Array.isArray(body) ? (body as { files?: unknown }).files : null;
  if (!Array.isArray(files) || !files.length || files.length > MAX_UPLOADS) return null;
  const out: GleanUpload[] = [];
  for (const f of files) {
    const { name, mimeType, data } = (f ?? {}) as Record<string, unknown>;
    if (typeof name !== 'string' || !/^[\w .-]{1,80}$/.test(name)) return null;
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') return null;
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || (data.length * 3) / 4 > MAX_UPLOAD_BYTES) return null;
    out.push({ name, mimeType, data });
  }
  return out;
}
