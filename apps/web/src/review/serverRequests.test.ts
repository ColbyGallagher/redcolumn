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

const src = new URL('../', import.meta.url);

/** Every source file of the app, tests aside, by its path from `src/`. */
const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.tsx?$/.test(name) && !/\.(test|d)\.tsx?$/.test(name))
  .map((path) => ({ path, text: readFileSync(new URL(path, src), 'utf8') }));

/** The files that may use the page's own `fetch`, and why. */
const ALLOWED: Record<string, string> = {
  'connect/config.ts': 'reads the configuration of the address the app is served from, before any server is chosen',
  'connect/desktopServer.ts': 'is the desktop way to a server: it wraps the page’s fetch with the address and the token',
  'library/catalog.ts': 'downloads the public tool library, which is not the redcolumn server',
  'review/serverWorkspace.ts': 'its page fetch serves a browser and the desktop app replaces it; not exported',
};
/** Single lines, where the rest of the file has to keep to the rule. */
const ALLOWED_LINES: Record<string, string> = {
  "review/openRevision.ts: checkSessionEnded: async () => (await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' })).status === 401,":
    'the browser half of the sync transport; the desktop half is above it',
};

// `fetch` handed on rather than called: as an argument, a prop, a default, a fallback or a result.
const AS_VALUE =
  /(?<!typeof\s)(?:^|[=(,?:{[|&>]|\breturn\s)\s*(?:(?:window|globalThis|self)\.)?fetch(?![\w$])(?!\s*\?\s*:)(?=\s*(?:$|[)\]},;|&?]|\.(?:bind|call|apply)\b))/;
/** The page's own `fetch` of a path, which the desktop app would ask of itself. */
const OF_A_PATH = /(?<![.\w$])(?:(?:window|globalThis|self)\.)?fetch\(\s*['"`]\//g;
const ANY_CALL = /(?<![.\w$])(?:(?:window|globalThis|self)\.)?fetch\(/;

/** What in one file breaks the rule. */
function violations(path: string, text: string): string[] {
  if (path in ALLOWED) return [];
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => (/^(\/\/|\*|\/\*)/.test(line) ? '' : line));
  // In these two folders every request is for the server: no call at all, and no caller free to pass none.
  const serverOnly = /^(review|connect)\//.test(path);
  const found = lines.filter((line) => AS_VALUE.test(line) || (serverOnly && (ANY_CALL.test(line) || /\bfetchImpl\?\s*:/.test(line))));
  // Over the whole text, as the path may be on the line after the call.
  const whole = lines.join('\n');
  for (const match of whole.matchAll(OF_A_PATH)) found.push(lines[whole.slice(0, match.index).split('\n').length - 1]!);
  return [...new Set(found)].map((line) => `${path}: ${line}`).filter((at) => !(at in ALLOWED_LINES));
}

test('nothing in the app sends a server request with the page’s own fetch', () => {
  assert.ok(sources.some((s) => s.path === 'App.tsx') && sources.some((s) => s.path.startsWith('components/studio/')), 'the whole of src is scanned');
  assert.deepEqual(sources.flatMap((s) => violations(s.path, s.text)), []);
  assert.ok(!/export (const |let |function |{[^}]*)pageFetch/.test(sources.find((s) => s.path === 'review/serverWorkspace.ts')!.text));
});

test('the rule catches the ways round it', () => {
  for (const [path, code] of [
    ['review/ProjectHome.tsx', 'void listNotifications({ limit: 50 }, fetch);'],
    ['review/ProjectHome.tsx', '<NotificationsPopover getFetch={() => fetch} />'],
    ['App.tsx', '<HistoryPanel fetchImpl={fetch} />'],
    ['components/Toolbar.tsx', "const res = await fetch('/api/projects');"],
    ['review/historyApi.ts', 'const send = given || fetch;'],
    // And their near relations.
    ['components/deep/er/Panel.tsx', 'await window.fetch(`/api/projects/${id}`);'],
    ['components/Panel.tsx', "await fetch(\n  '/auth/me',\n);"],
    ['components/Panel.tsx', 'const send = ok ? workspace.fetch : fetch;'],
    ['components/Panel.tsx', 'return fetch;'],
    ['components/Panel.tsx', 'run(window.fetch.bind(window));'],
    ['components/Panel.tsx', 'ask({ fetch });'],
    ['components/Panel.tsx', '  fetch,'],
  ] as const) {
    assert.notDeepEqual(violations(path, code), [], `${path}: ${code}`);
  }
  for (const code of [
    'const res = await fetch(picture.image);',
    'fetchImpl={serverWorkspace.fetch}',
    'fetcher: typeof fetch;',
    'private async fetch(url: string) {',
    '// Falls back to (fetch).',
  ]) {
    assert.deepEqual(violations('components/Panel.tsx', code), [], code);
  }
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
