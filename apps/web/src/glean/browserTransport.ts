import { GLEAN_API, gleanUploads } from '../../../desktop/src/glean/origin';
import type { GleanPath, GleanTransport } from './glean';

/**
 * Glean requests made by the page itself, for the web app. Glean's API only answers its own
 * websites (CORS), and the app's Content Security Policy lets the page reach only the hosts it
 * names, so in practice this works on a development server or behind a proxy; the desktop app
 * makes the calls from its main process instead (host.ts). The token lives in memory only.
 */
export function browserTransport(origin: string, token: string, fetchImpl: typeof fetch = (...args) => fetch(...args)): GleanTransport {
  return async (path: GleanPath, body, onChunk, signal) => {
    // Pictures for chat go as multipart/form-data; the browser sets its boundary.
    const uploads = path === 'files' ? gleanUploads(body) : null;
    if (path === 'files' && !uploads) throw new Error('That request is not allowed.');
    let sent: string | FormData = JSON.stringify(body);
    if (uploads) {
      sent = new FormData();
      for (const u of uploads) sent.append('files', new Blob([Uint8Array.from(atob(u.data), (c) => c.charCodeAt(0))], { type: u.mimeType }), u.name);
    }
    const res = await fetchImpl(`${origin}${GLEAN_API[path]}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, ...(uploads ? {} : { 'content-type': 'application/json' }), accept: 'application/json, text/plain' },
      body: sent,
      signal,
    });
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (text) onChunk(text);
      }
      const rest = decoder.decode();
      if (rest) onChunk(rest);
    }
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  };
}
