import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type BrowserContext, type Route } from '@playwright/test';

// A Project kept in Dropbox, in the browser: sign in to Dropbox (PKCE, in a window of its own), make
// the Project, add a PDF, check it out and check it in. Dropbox itself is stood in for with
// page routes that follow its HTTP API v2: RPC calls with JSON bodies on api.dropboxapi.com, content
// calls with a Dropbox-API-Arg header on content.dropboxapi.com, and its error bodies.
//
// The build has no Dropbox app key in the test server's environment, so the dev build's test hook
// (localStorage `nb.e2e.dropboxAppKey`, read only by development and VITE_E2E builds) supplies one.

const ACCOUNT = { account_id: 'dbid:e2e', email: 'tester@example.com', name: { display_name: 'E2E Tester' } };
const APP_KEY = 'e2e-app-key';

interface Node {
  id: string;
  name: string;
  parent: string | null;
  folder: boolean;
  rev: string;
  body: Buffer;
  modified: string;
  path?: string;
  sharedId?: string;
}

/** One person's Dropbox, as far as the app reaches it. */
class FakeDropbox {
  nodes = new Map<string, Node>();
  /** The PKCE challenge and state of the sign-in under way. */
  pending: { challenge: string; redirect: string } | null = null;
  tokens = new Set<string>();
  calls: { path: string; arg: Record<string, unknown> | null }[] = [];
  private n = 0;

  private stamp() {
    this.n++;
    return { rev: this.n.toString(16).padStart(9, '0'), modified: new Date(Date.UTC(2026, 0, 1, 0, 0, this.n)).toISOString().replace('.000', '') };
  }

  private add(parent: string | null, name: string, folder: boolean, body: Buffer = Buffer.alloc(0)): Node {
    const node: Node = { id: `id:e${this.n + 1}`, name, parent, folder, body, ...this.stamp() };
    this.nodes.set(node.id, node);
    return node;
  }

  private sharedRoot(node: Node | undefined): Node | undefined {
    for (let n = node; n; n = n.parent ? this.nodes.get(n.parent) : undefined) if (n.sharedId) return n;
    return undefined;
  }

  private meta(node: Node) {
    const root = this.sharedRoot(node);
    const path = node.path ?? (root && node !== root ? `${root.path}/${node.name.toLowerCase()}` : undefined);
    return {
      '.tag': node.folder ? 'folder' : 'file',
      id: node.id,
      name: node.name,
      ...(path ? { path_lower: path, path_display: path } : {}),
      ...(node.folder ? {} : { rev: node.rev, size: node.body.byteLength, server_modified: node.modified, client_modified: node.modified }),
      ...(root && node !== root ? { sharing_info: { read_only: false, parent_shared_folder_id: root.sharedId } } : {}),
    };
  }

  private resolve(path: string): Node | undefined {
    if (path.startsWith('id:')) return this.nodes.get(path);
    const m = /^ns:(\d+)(?:\/(.+))?$/.exec(path);
    if (m) {
      const root = [...this.nodes.values()].find((n) => n.sharedId === m[1]);
      return m[2] ? [...this.nodes.values()].find((n) => n.parent === root?.id && n.name.toLowerCase() === m[2]!.toLowerCase()) : root;
    }
    return [...this.nodes.values()].find((n) => n.path === path.toLowerCase());
  }

  private folderMeta(root: Node) {
    return { shared_folder_id: root.sharedId, name: root.name, path_lower: root.path, access_type: { '.tag': 'owner' }, preview_url: `https://www.dropbox.com/scl/fo/${root.sharedId}/p` };
  }

  /** Files whose names start with `prefix` in the Project folder. */
  files(prefix: string) {
    return [...this.nodes.values()].filter((n) => !n.folder && n.name.startsWith(prefix));
  }

  handle(path: string, arg: Record<string, unknown> | null, body: Buffer): { status: number; body: string | Buffer; headers?: Record<string, string> } {
    this.calls.push({ path, arg });
    const ok = (v: unknown) => ({ status: 200, body: JSON.stringify(v) });
    const fail = (summary: string) => ({ status: 409, body: JSON.stringify({ error_summary: summary, error: { '.tag': summary.split('/')[0] } }) });
    switch (path) {
      case '/2/users/get_current_account':
        return ok(ACCOUNT);
      case '/2/files/create_folder_v2': {
        const node = this.add(null, String(arg!.path).split('/').pop()!, true);
        node.path = String(arg!.path).toLowerCase();
        return ok({ metadata: this.meta(node) });
      }
      case '/2/sharing/share_folder': {
        const node = this.resolve(String(arg!.path))!;
        node.sharedId = '7001';
        return ok({ '.tag': 'complete', ...this.folderMeta(node) });
      }
      case '/2/sharing/get_folder_metadata': {
        const root = [...this.nodes.values()].find((n) => n.sharedId === arg!.shared_folder_id);
        return root ? ok(this.folderMeta(root)) : fail('access_error/invalid_id/..');
      }
      case '/2/sharing/create_shared_link_with_settings':
        return ok({ '.tag': 'folder', url: 'https://www.dropbox.com/scl/fo/7001x/link?rlkey=k&dl=0', name: 'link', link_permissions: { effective_audience: { '.tag': 'members' } } });
      case '/2/files/list_folder': {
        const folder = this.resolve(String(arg!.path));
        if (!folder) return fail('path/not_found/..');
        return ok({ entries: [...this.nodes.values()].filter((n) => n.parent === folder.id).map((n) => this.meta(n)), cursor: 'c', has_more: false });
      }
      case '/2/files/download': {
        const node = this.resolve(String(arg!.path));
        if (!node) return fail('path/not_found/..');
        return { status: 200, body: node.body, headers: { 'dropbox-api-result': JSON.stringify(this.meta(node)), 'content-type': 'application/octet-stream' } };
      }
      case '/2/files/upload': {
        const mode = arg!.mode as { '.tag': string; update?: string };
        const target = String(arg!.path);
        if (mode['.tag'] === 'update') {
          const node = this.resolve(target);
          if (!node) return fail('path/not_found/..');
          if (node.rev !== mode.update) return fail('path/conflict/file/..');
          Object.assign(node, { body }, this.stamp());
          return ok(this.meta(node));
        }
        const slash = target.lastIndexOf('/');
        const folder = this.resolve(target.slice(0, slash))!;
        const name = target.slice(slash + 1);
        if ([...this.nodes.values()].some((n) => n.parent === folder.id && n.name.toLowerCase() === name.toLowerCase())) return fail('path/conflict/file/..');
        return ok(this.meta(this.add(folder.id, name, false, body)));
      }
      case '/2/files/delete_v2': {
        const node = this.resolve(String(arg!.path));
        if (!node) return fail('path_lookup/not_found/..');
        this.nodes.delete(node.id);
        return ok({ metadata: this.meta(node) });
      }
    }
    return { status: 400, body: `unexpected ${path}` };
  }
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, dropbox-api-arg', 'access-control-expose-headers': 'dropbox-api-result' };

/** Answers every Dropbox host the app (and its sign-in window) reaches. */
async function standIn(context: BrowserContext, dbx: FakeDropbox, origin: string) {
  // The sign-in page: Dropbox would ask the person, then send the window back with a one-time code.
  await context.route('https://www.dropbox.com/oauth2/authorize**', (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('client_id')).toBe(APP_KEY);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('token_access_type')).toBe('offline');
    dbx.pending = { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! };
    expect(dbx.pending.redirect).toBe(`${origin}/dropbox-redirect.html`);
    return route.fulfill({ status: 302, headers: { location: `${dbx.pending.redirect}?code=e2e-code&state=${encodeURIComponent(url.searchParams.get('state')!)}` } });
  });
  const answer = async (route: Route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const path = new URL(req.url()).pathname;
    const body = req.postDataBuffer() ?? Buffer.alloc(0);
    const send = (status: number, out: string | Buffer, headers: Record<string, string> = {}) => route.fulfill({ status, body: out, headers: { 'content-type': 'application/json', ...CORS, ...headers } });
    if (path === '/oauth2/token') {
      const form = new URLSearchParams(body.toString());
      // The code is good only with the verifier whose SHA-256 the sign-in page was given.
      const verified = form.get('grant_type') === 'authorization_code' && form.get('code') === 'e2e-code' && form.get('client_id') === APP_KEY && dbx.pending && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === dbx.pending.challenge && form.get('redirect_uri') === dbx.pending.redirect;
      if (!verified) return send(400, JSON.stringify({ error: 'invalid_grant' }));
      dbx.tokens.add('tok-e2e');
      return send(200, JSON.stringify({ access_token: 'tok-e2e', token_type: 'bearer', expires_in: 14400, refresh_token: 'refresh-e2e', account_id: ACCOUNT.account_id }));
    }
    const token = /^Bearer (.+)$/.exec(req.headers().authorization ?? '')?.[1];
    if (!token || !dbx.tokens.has(token)) return send(401, JSON.stringify({ error_summary: 'invalid_access_token/..', error: { '.tag': 'invalid_access_token' } }));
    const header = req.headers()['dropbox-api-arg'];
    const arg = header ? (JSON.parse(header) as Record<string, unknown>) : body.byteLength ? (JSON.parse(body.toString()) as Record<string, unknown>) : null;
    const out = dbx.handle(path, arg, body);
    return send(out.status, out.body, out.headers);
  };
  await context.route('https://api.dropboxapi.com/**', answer);
  await context.route('https://content.dropboxapi.com/**', answer);
}

test('a Project in Dropbox: sign in, make it, add a PDF, check it out and check it in', async ({ browser, baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== 'web', 'Dropbox Projects are in the browser build only: the desktop app has no web address for Dropbox to return its sign-in to.');
  test.setTimeout(120_000);
  const origin = new URL(baseURL!).origin;
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 }, locale: 'en-US', timezoneId: 'UTC' });
  await context.addInitScript((key) => {
    try {
      if (sessionStorage.getItem('e2e.seeded')) return;
      sessionStorage.setItem('e2e.seeded', '1');
      localStorage.setItem('nb.author', 'E2E Tester');
      localStorage.setItem('nb.e2e.dropboxAppKey', key);
    } catch {}
  }, APP_KEY);
  const dbx = new FakeDropbox();
  await standIn(context, dbx, origin);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto('/');
    await page.waitForFunction(() => !!window.__nb?.commands);
    await page.locator('nav button[data-panel="projects"]').click();

    // + New offers Dropbox (the only place set up here), and the sign-in is kept to this tab.
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await page.getByRole('menuitem', { name: 'New project in Dropbox', exact: true }).click();
    await page.getByRole('dialog', { name: 'New Project' }).getByRole('textbox').fill('Harbor Office');
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page.getByRole('radio', { name: /This tab only/ })).toBeChecked();
    const popup = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    // The sign-in window goes to Dropbox, comes back to dropbox-redirect.html and closes itself.
    await (await popup).waitForEvent('close');

    await expect(page.locator('.rc-project-bar .name')).toHaveText('Harbor Office', { timeout: 20_000 });
    await expect(page.locator('.rc-project-bar')).toContainText('Kept in: Dropbox');
    // The token is kept for this tab only, never in the browser's lasting storage.
    expect(await page.evaluate(() => [!!sessionStorage.getItem('nb.dropbox.tokens'), !!localStorage.getItem('nb.dropbox.tokens')])).toEqual([true, false]);
    const folder = dbx.calls.find((c) => c.path === '/2/files/create_folder_v2')!.arg as { path: string };
    expect(folder.path).toBe('/redcolumn/Harbor Office (redcolumn project)');
    expect(dbx.files('project.json').length).toBe(1);

    // Add a PDF.
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Add PDFs…', exact: true }).click();
    await (await chooser).setFiles({ name: 'A-101.pdf', mimeType: 'application/pdf', buffer: readFileSync(join(import.meta.dirname, '../fixtures/plan.pdf')) });
    const row = page.locator('.rc-tree-row', { hasText: 'A-101.pdf' });
    await expect(row).toBeVisible({ timeout: 20_000 });
    // Revision 1 is a PDF in the Project folder, recognised by its name.
    expect(dbx.files('').filter((n) => n.name.endsWith('.pdf')).length).toBe(1);

    // Check it out: a lock file goes up, and the file opens in a tab.
    await row.click();
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByRole('button', { name: 'Check Out', exact: true }).click();
    // Checked out, it opens in a tab (in front of the Project's files) to be worked on.
    await expect(page.getByRole('tab', { name: /^A-101/ })).toHaveAttribute('aria-selected', 'true', { timeout: 20_000 });
    expect(dbx.files('lock-').length).toBe(1);
    await page.getByRole('button', { name: 'Show files', exact: true }).click();
    await row.click();
    if (!(await page.getByRole('button', { name: 'Check In…', exact: true }).isVisible())) await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Check In…', exact: true })).toBeEnabled();

    // Check it in: revision 2 goes up and the lock is deleted.
    await page.getByRole('button', { name: 'Check In…', exact: true }).click();
    await page.getByRole('dialog', { name: 'Check In A-101.pdf' }).getByRole('textbox').fill('Issued for construction');
    await page.getByRole('button', { name: 'Check In', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Revisions (2)', exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole('button', { name: 'Check Out', exact: true })).toBeVisible();
    expect(dbx.files('lock-').length).toBe(0);
    expect(dbx.files('').filter((n) => n.name.endsWith('.pdf')).length).toBe(2);
    // Every Dropbox call carried the token, and only to Dropbox's own hosts (the routes above).
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
