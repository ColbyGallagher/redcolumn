// Every request to the redcolumn server goes through the workspace's fetch. In a browser the page and
// the server are one address, so a plain fetch works too; in the desktop app the page is the app's own,
// and only the workspace knows the chosen server and its sign-in.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createDesktopServerFetch } from '../connect/desktopServer.ts';
import { listNotifications } from './notificationsApi.ts';
import { getProcess } from './processApi.ts';
import { ServerWorkspace } from './serverWorkspace.ts';

const sources = ['.', '../connect'].flatMap((folder) =>
  readdirSync(new URL(`${folder}/`, import.meta.url))
    .filter((name) => /\.tsx?$/.test(name) && !name.includes('.test.'))
    .map((name) => ({ path: `${folder}/${name}`, lines: readFileSync(new URL(`${folder}/${name}`, import.meta.url), 'utf8').split(/\r?\n/) })),
);

/** The lines that may use the page's own `fetch`, and why. */
const PAGE_FETCH = [
  // The workspace itself: its page fetch serves the browser, and the desktop app replaces it. Not exported.
  './serverWorkspace.ts',
  // The browser half of the sync transport; the desktop half is above it.
  "./openRevision.ts: checkSessionEnded: async () => (await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' })).status === 401,",
  // The app's own configuration, and the desktop's way of reaching a server.
  './../connect/config.ts',
  './../connect/desktopServer.ts',
];

test('no server request module falls back to the page’s own fetch', () => {
  const found: string[] = [];
  for (const { path, lines } of sources) {
    const at = path.startsWith('../') ? `./${path}` : path;
    if (PAGE_FETCH.includes(at)) continue;
    for (const line of lines) {
      const code = line.trim();
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
      // A bare or window.fetch call, or `fetch` standing in as a default.
      const plain = /(^|[^.\w])(window\.|globalThis\.)?fetch\(/.test(code) || /(=|\?\?)\s*(fetch|defaultFetch|pageFetch)\b(?!\()/.test(code);
      // Or a caller left free to pass none.
      const optional = /\bfetchImpl\?\s*:/.test(code);
      if ((plain || optional) && !PAGE_FETCH.includes(`${at}: ${code}`)) found.push(`${at}: ${code}`);
    }
  }
  assert.deepEqual(found, []);
  assert.ok(!sources.find((s) => s.path === './serverWorkspace.ts')!.lines.some((line) => /export (const |let |function |{[^}]*)pageFetch/.test(line)));
});

/** A workspace with ada signed in, whose server answers every request with `body`. */
async function signedInAt(origin: string | null, body: unknown) {
  const asked: { url: string; authorization: string | null }[] = [];
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    return Response.json(body);
  };
  const workspace = new ServerWorkspace(answer);
  if (origin) workspace.configureDesktopServer({ server: { storageKey: origin, origin }, fetchImpl: createDesktopServerFetch(origin, async () => ({ accessToken: 'ada-token' }) as never, answer) });
  workspace.signedIn({ id: 'ada', email: 'ada@example.test', name: 'Ada Example' } as never);
  await new Promise((done) => setImmediate(done));
  asked.length = 0;
  return { workspace, asked };
}

for (const [where, origin, base, authorization] of [
  ['the desktop app asks the chosen server, signed in', 'https://review.example.test', 'https://review.example.test', 'Bearer ada-token'],
  ['a browser asks the address it was served from', null, '', null],
] as const) {
  test(`Process and Notifications: ${where}`, async () => {
    const { workspace, asked } = await signedInAt(origin, { notifications: [], unreadCount: 0 });
    await listNotifications({ limit: 50 }, workspace.authenticatedFetch());
    await getProcess('p1', undefined, workspace.authenticatedFetch());
    assert.deepEqual(asked, [
      { url: `${base}/api/notifications?limit=50`, authorization },
      { url: `${base}/api/projects/p1/process`, authorization },
    ]);
  });
}
