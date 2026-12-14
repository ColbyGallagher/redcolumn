import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { DriveAuthError, DriveForbiddenError } from './DriveApi';
import { authorizeUrl, codeChallenge, DropboxAuth, newVerifier, parseDropboxLink, redirectAnswer } from './dropbox';
import { DropboxDrive, DropboxError, type DropboxTokens } from './dropboxDrive';
import { CheckedOutError, Project } from '../projects/Project';

// ---- A stand-in for Dropbox's API and content servers, following their request and answer shapes ----

interface Node {
  id: string;
  name: string;
  /** The folder it is in (null at the top of someone's Dropbox). */
  parent: string | null;
  folder: boolean;
  rev: string;
  body: Buffer<ArrayBufferLike>;
  modified: string;
  /** For a folder that is shared: its shared folder ID. */
  sharedId?: string;
  /** Path of a top folder in its owner's Dropbox. */
  path?: string;
}

interface Shared {
  id: string;
  folderId: string;
  /** Account ID to access type (owner, editor, viewer). */
  members: Map<string, string>;
  invitees: Map<string, string>;
  /** Where each member has it mounted. */
  mounts: Map<string, string>;
  links: { url: string; audience: string; access: string }[];
}

const ACCOUNTS: Record<string, { email: string; name: string }> = {
  'dbid:hana': { email: 'hana@example.com', name: 'Hana' },
  'dbid:sam': { email: 'sam@example.com', name: 'Sam' },
};

class FakeDropbox {
  nodes = new Map<string, Node>();
  shared = new Map<string, Shared>();
  /** Access tokens to accounts; ones that ran out answer 401. */
  tokens = new Map<string, string>();
  expired = new Set<string>();
  refreshTokens = new Map<string, string>();
  /** Sign-in codes: the PKCE challenge they were asked for with, and who signed in. */
  codes = new Map<string, { challenge: string; account: string; redirect: string }>();
  revoked: string[] = [];
  calls: { path: string; arg: unknown; token: string }[] = [];
  /** The next call answers 429 with this Retry-After. */
  throttle: string | null = null;
  /** The next call answers 409 with this error (a refusal with no Retry-After). */
  refuse: string | null = null;
  /** share_folder hands back a job, which reports "in progress" once before it completes. */
  asyncShare = false;
  private jobs = new Map<string, { sharedId: string; checks: number }>();
  /** Entries per list_folder page, to exercise /continue. */
  pageSize = 4;
  private n = 0;
  private clock = 0;

  token(account: string): string {
    const t = `tok-${account.slice(5)}-${++this.n}`;
    this.tokens.set(t, account);
    return t;
  }

  private rev() {
    return (++this.n).toString(16).padStart(9, '0');
  }

  private now() {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.clock)).toISOString().replace('.000', '');
  }

  private newNode(parent: string | null, name: string, folder: boolean, body: Buffer = Buffer.alloc(0)): Node {
    const node: Node = { id: `id:n${++this.n}`, name, parent, folder, rev: this.rev(), body, modified: this.now() };
    this.nodes.set(node.id, node);
    return node;
  }

  /** The shared folder a node is in (itself, for a shared folder's own node). */
  private sharedOf(node: Node | undefined): Shared | null {
    for (let n = node; n; n = n.parent ? this.nodes.get(n.parent) : undefined) if (n.sharedId) return this.shared.get(n.sharedId)!;
    return null;
  }

  private access(account: string, node: Node): string | null {
    const s = this.sharedOf(node);
    if (!s) {
      let top = node;
      while (top.parent) top = this.nodes.get(top.parent)!;
      return top.path?.startsWith(`/${account}/`) ? 'owner' : null;
    }
    return s.members.get(account) ?? null;
  }

  private pathOf(account: string, node: Node): string | undefined {
    const parts: string[] = [];
    for (let n: Node | undefined = node; n; n = n.parent ? this.nodes.get(n.parent) : undefined) {
      if (n.sharedId) {
        const mount = this.shared.get(n.sharedId)!.mounts.get(account);
        if (!mount) return undefined;
        return [mount, ...parts].join('/').toLowerCase();
      }
      if (!n.parent) return [n.path!.replace(`/${account}`, ''), ...parts].join('/').toLowerCase();
      parts.unshift(n.name);
    }
    return undefined;
  }

  private meta(account: string, node: Node) {
    const s = this.sharedOf(node);
    const path = this.pathOf(account, node);
    return {
      '.tag': node.folder ? 'folder' : 'file',
      id: node.id,
      name: node.name,
      ...(path ? { path_lower: path, path_display: path } : {}),
      ...(node.folder
        ? { ...(node.sharedId ? { shared_folder_id: node.sharedId, sharing_info: { read_only: false, shared_folder_id: node.sharedId } } : s ? { sharing_info: { read_only: false, parent_shared_folder_id: s.id } } : {}) }
        : { rev: node.rev, size: node.body.byteLength, server_modified: node.modified, client_modified: node.modified, ...(s ? { sharing_info: { read_only: s.members.get(account) === 'viewer', parent_shared_folder_id: s.id } } : {}) }),
    };
  }

  /** A path as Dropbox takes it: `/a/b`, `id:…`, `ns:<shared folder>` or `ns:<shared folder>/name`. */
  private resolve(account: string, path: string): Node | null {
    if (path.startsWith('id:')) return this.nodes.get(path) ?? null;
    let m = /^ns:(\d+)(?:\/(.+))?$/.exec(path);
    if (m) {
      const s = this.shared.get(m[1]!);
      if (!s || !s.members.has(account)) return null;
      const folder = this.nodes.get(s.folderId)!;
      return m[2] ? this.child(folder.id, m[2]) : folder;
    }
    m = /^(.*)\/([^/]+)$/.exec(path);
    if (!m) return null;
    for (const n of this.nodes.values()) if (this.pathOf(account, n) === path.toLowerCase()) return n;
    return null;
  }

  private child(parent: string, name: string): Node | null {
    return [...this.nodes.values()].find((n) => n.parent === parent && n.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  private sharedFolderMeta(account: string, s: Shared) {
    const node = this.nodes.get(s.folderId)!;
    const mount = s.mounts.get(account);
    return {
      shared_folder_id: s.id,
      name: node.name,
      access_type: { '.tag': s.members.get(account) ?? 'viewer' },
      ...(mount ? { path_lower: mount.toLowerCase() } : {}),
      preview_url: `https://www.dropbox.com/scl/fo/${s.id}/preview`,
    };
  }

  // Answers.
  private static err(status: number, summary: string, error: unknown = { '.tag': summary.split('/')[0] }) {
    return { status, body: JSON.stringify({ error_summary: summary, error }) };
  }

  handle(path: string, account: string, arg: Record<string, unknown> | null, body: Buffer): { status: number; body: string | Buffer; headers?: Record<string, string> } {
    const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });
    const nodeAt = (p: string) => this.resolve(account, p);
    const writable = (node: Node) => {
      const a = this.access(account, node);
      return a === 'owner' || a === 'editor';
    };
    switch (path) {
      case '/2/users/get_current_account':
        return ok({ account_id: account, email: ACCOUNTS[account]!.email, name: { display_name: ACCOUNTS[account]!.name } });
      case '/2/auth/token/revoke':
        return { status: 200, body: 'null' };
      case '/2/files/create_folder_v2': {
        const p = String(arg!.path);
        const leaf = p.split('/').pop()!;
        let name = leaf;
        for (let k = 1; [...this.nodes.values()].some((n) => n.path === `/${account}${p.replace(leaf, name)}`); k++) name = `${leaf} (${k})`;
        const node = this.newNode(null, name, true);
        node.path = `/${account}${p.slice(0, p.length - leaf.length)}${name}`;
        return ok({ metadata: this.meta(account, node) });
      }
      case '/2/sharing/share_folder': {
        const node = nodeAt(String(arg!.path));
        if (!node) return FakeDropbox.err(409, 'bad_path/not_found/..');
        if (node.sharedId) return FakeDropbox.err(409, 'bad_path/already_shared/..', { '.tag': 'bad_path', bad_path: { '.tag': 'already_shared' } });
        const id = String(100 + this.shared.size);
        node.sharedId = id;
        const mount = this.pathOf(account, { ...node, sharedId: undefined })!;
        this.shared.set(id, { id, folderId: node.id, members: new Map([[account, 'owner']]), invitees: new Map(), mounts: new Map([[account, mount]]), links: [] });
        if (this.asyncShare) {
          const job = `job-${id}`;
          this.jobs.set(job, { sharedId: id, checks: 0 });
          return ok({ '.tag': 'async_job_id', async_job_id: job });
        }
        return ok({ '.tag': 'complete', ...this.sharedFolderMeta(account, this.shared.get(id)!) });
      }
      case '/2/sharing/check_share_job_status': {
        const job = this.jobs.get(String(arg!.async_job_id))!;
        if (job.checks++ === 0) return ok({ '.tag': 'in_progress' });
        return ok({ '.tag': 'complete', ...this.sharedFolderMeta(account, this.shared.get(job.sharedId)!) });
      }
      case '/2/sharing/get_folder_metadata': {
        const s = this.shared.get(String(arg!.shared_folder_id));
        if (!s || (!s.members.has(account) && !s.invitees.has(ACCOUNTS[account]!.email))) return FakeDropbox.err(409, 'access_error/invalid_id/..');
        return ok(this.sharedFolderMeta(account, s));
      }
      case '/2/sharing/mount_folder': {
        const s = this.shared.get(String(arg!.shared_folder_id));
        if (!s || !s.members.has(account)) return FakeDropbox.err(409, 'access_error/no_permission/..');
        if (s.mounts.has(account)) return FakeDropbox.err(409, 'already_mounted/..');
        s.mounts.set(account, `/${this.nodes.get(s.folderId)!.name}`);
        return ok(this.sharedFolderMeta(account, s));
      }
      case '/2/sharing/add_folder_member': {
        const s = this.shared.get(String(arg!.shared_folder_id))!;
        if (s.members.get(account) !== 'owner') return FakeDropbox.err(409, 'access_error/no_permission/..');
        for (const m of arg!.members as { member: { email: string }; access_level: { '.tag': string } }[]) {
          const known = Object.entries(ACCOUNTS).find(([, a]) => a.email === m.member.email)?.[0];
          // A Dropbox user is a member at once (as if they accepted); anyone else stays an invitee.
          if (known) s.members.set(known, m.access_level['.tag']);
          else s.invitees.set(m.member.email, m.access_level['.tag']);
        }
        return { status: 200, body: 'null' };
      }
      case '/2/sharing/list_folder_members':
      case '/2/sharing/list_folder_members/continue': {
        const s = this.shared.get(String(path.endsWith('continue') ? String(arg!.cursor).slice(2) : arg!.shared_folder_id))!;
        const users = [...s.members].map(([id, access]) => ({ access_type: { '.tag': access }, is_inherited: false, user: { account_id: id, email: ACCOUNTS[id]!.email, display_name: ACCOUNTS[id]!.name } }));
        // Users on the first page, invitees on the next.
        if (!path.endsWith('continue')) return ok({ users, groups: [], invitees: [], cursor: `c:${s.id}` });
        return ok({ users: [], groups: [], invitees: [...s.invitees].map(([email, access]) => ({ access_type: { '.tag': access }, is_inherited: false, invitee: { '.tag': 'email', email } })) });
      }
      case '/2/sharing/update_folder_member': {
        const s = this.shared.get(String(arg!.shared_folder_id))!;
        const member = arg!.member as { '.tag': string; dropbox_id?: string; email?: string };
        const level = (arg!.access_level as { '.tag': string })['.tag'];
        if (member['.tag'] === 'dropbox_id') s.members.set(member.dropbox_id!, level);
        else s.invitees.set(member.email!, level);
        return ok({});
      }
      case '/2/sharing/remove_folder_member': {
        const s = this.shared.get(String(arg!.shared_folder_id))!;
        const member = arg!.member as { '.tag': string; dropbox_id?: string; email?: string };
        if (member['.tag'] === 'dropbox_id') s.members.delete(member.dropbox_id!);
        else s.invitees.delete(member.email!);
        return ok({ '.tag': 'async_job_id', async_job_id: 'remove-1' });
      }
      case '/2/sharing/create_shared_link_with_settings': {
        const node = nodeAt(String(arg!.path))!;
        const s = this.sharedOf(node)!;
        const settings = arg!.settings as { audience: { '.tag': string }; access: { '.tag': string } };
        const url = `https://www.dropbox.com/scl/fo/${s.id}x/link?rlkey=k${s.links.length}&dl=0`;
        s.links.push({ url, audience: settings.audience['.tag'], access: settings.access['.tag'] });
        return ok({ '.tag': 'folder', url, name: node.name, link_permissions: { effective_audience: settings.audience, link_access_level: settings.access } });
      }
      case '/2/sharing/list_shared_links': {
        const node = nodeAt(String(arg!.path))!;
        const s = this.sharedOf(node)!;
        return ok({ links: s.links.map((l) => ({ '.tag': 'folder', url: l.url, link_permissions: { effective_audience: { '.tag': l.audience }, link_access_level: { '.tag': l.access } } })), has_more: false });
      }
      case '/2/sharing/modify_shared_link_settings':
      case '/2/sharing/revoke_shared_link': {
        for (const s of this.shared.values()) {
          const at = s.links.findIndex((l) => l.url === arg!.url);
          if (at < 0) continue;
          if (path.endsWith('revoke_shared_link')) s.links.splice(at, 1);
          else s.links[at]!.access = (arg!.settings as { access: { '.tag': string } }).access['.tag'];
          return { status: 200, body: path.endsWith('revoke_shared_link') ? 'null' : JSON.stringify({ url: arg!.url }) };
        }
        return FakeDropbox.err(409, 'shared_link_not_found/..');
      }
      case '/2/sharing/get_shared_link_metadata': {
        const s = [...this.shared.values()].find((x) => x.links.some((l) => l.url === arg!.url));
        if (!s) return FakeDropbox.err(409, 'shared_link_not_found/..');
        const mount = s.mounts.get(account);
        return ok({ '.tag': 'folder', url: arg!.url, id: s.folderId, name: this.nodes.get(s.folderId)!.name, ...(mount ? { path_lower: mount.toLowerCase() } : {}) });
      }
      case '/2/files/get_metadata': {
        const node = nodeAt(String(arg!.path));
        return node ? ok(this.meta(account, node)) : FakeDropbox.err(409, 'path/not_found/..');
      }
      case '/2/files/list_folder':
      case '/2/files/list_folder/continue': {
        let folder: Node | null;
        let from = 0;
        if (path.endsWith('continue')) {
          const [id, at] = String(arg!.cursor).split('@');
          folder = this.nodes.get(id!)!;
          from = Number(at);
        } else folder = nodeAt(String(arg!.path));
        if (!folder) return FakeDropbox.err(409, 'path/not_found/..');
        if (!this.access(account, folder)) return FakeDropbox.err(409, 'path/not_found/..');
        const kids = [...this.nodes.values()].filter((n) => n.parent === folder!.id);
        const page = kids.slice(from, from + this.pageSize);
        return ok({ entries: page.map((n) => this.meta(account, n)), cursor: `${folder.id}@${from + page.length}`, has_more: from + page.length < kids.length });
      }
      case '/2/files/download': {
        const node = nodeAt(String(arg!.path));
        if (!node || node.folder || !this.access(account, node)) return FakeDropbox.err(409, 'path/not_found/..');
        return { status: 200, body: node.body, headers: { 'dropbox-api-result': JSON.stringify(this.meta(account, node)), 'content-type': 'application/octet-stream' } };
      }
      case '/2/files/upload':
        return this.commit(account, arg!, body);
      case '/2/files/upload_session/start': {
        const id = `sess-${++this.n}`;
        this.sessions.set(id, body);
        return ok({ session_id: id });
      }
      case '/2/files/upload_session/append_v2': {
        const cursor = arg!.cursor as { session_id: string; offset: number };
        const sofar = this.sessions.get(cursor.session_id)!;
        if (cursor.offset !== sofar.byteLength) return FakeDropbox.err(409, 'incorrect_offset/..');
        this.sessions.set(cursor.session_id, Buffer.concat([sofar, body]));
        return { status: 200, body: 'null' };
      }
      case '/2/files/upload_session/finish': {
        const cursor = arg!.cursor as { session_id: string; offset: number };
        const sofar = this.sessions.get(cursor.session_id)!;
        if (cursor.offset !== sofar.byteLength) return FakeDropbox.err(409, 'lookup_failed/incorrect_offset/..');
        return this.commit(account, arg!.commit as Record<string, unknown>, Buffer.concat([sofar, body]));
      }
      case '/2/files/delete_v2': {
        const node = nodeAt(String(arg!.path));
        if (!node) return FakeDropbox.err(409, 'path_lookup/not_found/..');
        if (!writable(node)) return FakeDropbox.err(409, 'path_write/no_write_permission/..');
        this.nodes.delete(node.id);
        return ok({ metadata: this.meta(account, node) });
      }
    }
    return FakeDropbox.err(400, `unexpected ${path}`);
  }

  sessions = new Map<string, Buffer>();

  /** files/upload and upload_session/finish: add (taking a free name) or update at a rev. */
  private commit(account: string, arg: Record<string, unknown>, body: Buffer) {
    const path = String(arg.path);
    const mode = arg.mode as { '.tag': string; update?: string };
    if (mode['.tag'] === 'update') {
      const node = this.resolve(account, path);
      if (!node) return FakeDropbox.err(409, 'path/not_found/..');
      if (!['owner', 'editor'].includes(this.access(account, node) ?? '')) return FakeDropbox.err(409, 'path/no_write_permission/..');
      if (node.rev !== mode.update) return FakeDropbox.err(409, 'path/conflict/file/..', { '.tag': 'path', reason: { '.tag': 'conflict', conflict: { '.tag': 'file' } } });
      node.body = body;
      node.rev = this.rev();
      node.modified = this.now();
      return { status: 200, body: JSON.stringify(this.meta(account, node)) };
    }
    const slash = path.lastIndexOf('/');
    const folder = this.resolve(account, path.slice(0, slash));
    if (!folder) return FakeDropbox.err(409, 'path/not_found/..');
    if (!['owner', 'editor'].includes(this.access(account, folder) ?? '')) return FakeDropbox.err(409, 'path/no_write_permission/..');
    const name = path.slice(slash + 1);
    let free = name;
    for (let k = 1; this.child(folder.id, free); k++) {
      if (!arg.autorename) return FakeDropbox.err(409, 'path/conflict/file/..');
      const dot = name.lastIndexOf('.');
      free = `${name.slice(0, dot)} (${k})${name.slice(dot)}`;
    }
    return { status: 200, body: JSON.stringify(this.meta(account, this.newNode(folder.id, free, false, body))) };
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

let dbx: FakeDropbox;
let server: Server;
let base = '';

before(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = new URL(req.url!, 'http://x').pathname;
    const send = (status: number, out: string | Buffer, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(out);
    };
    if (req.method !== 'POST') return send(405, '');
    if (path === '/oauth2/token') {
      const form = new URLSearchParams(body.toString());
      if (form.get('client_id') !== 'app-key') return send(400, JSON.stringify({ error: 'invalid_client' }));
      if (form.get('grant_type') === 'authorization_code') {
        const code = dbx.codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (!code || createHash('sha256').update(verifier).digest('base64url') !== code.challenge || form.get('redirect_uri') !== code.redirect) return send(400, JSON.stringify({ error: 'invalid_grant' }));
        dbx.codes.delete(form.get('code')!);
        const refresh = `refresh-${code.account.slice(5)}`;
        dbx.refreshTokens.set(refresh, code.account);
        return send(200, JSON.stringify({ access_token: dbx.token(code.account), token_type: 'bearer', expires_in: 14400, refresh_token: refresh, account_id: code.account, uid: '1' }));
      }
      const account = dbx.refreshTokens.get(form.get('refresh_token') ?? '');
      if (form.get('grant_type') !== 'refresh_token' || !account) return send(400, JSON.stringify({ error: 'invalid_grant' }));
      return send(200, JSON.stringify({ access_token: dbx.token(account), token_type: 'bearer', expires_in: 14400 }));
    }
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const account = dbx.tokens.get(token);
    if (!account) return send(401, JSON.stringify({ error_summary: 'invalid_access_token/..', error: { '.tag': 'invalid_access_token' } }));
    if (dbx.expired.has(token)) return send(401, JSON.stringify({ error_summary: 'expired_access_token/..', error: { '.tag': 'expired_access_token' } }));
    if (dbx.throttle !== null) {
      const wait = dbx.throttle;
      dbx.throttle = null;
      return send(429, JSON.stringify({ error_summary: 'too_many_requests/..', error: { reason: { '.tag': 'too_many_requests' }, retry_after: Number(wait) } }), { 'retry-after': wait });
    }
    if (dbx.refuse !== null) {
      const summary = dbx.refuse;
      dbx.refuse = null;
      return send(409, JSON.stringify({ error_summary: summary, error: { '.tag': summary.split('/')[0] } }));
    }
    if (path === '/2/auth/token/revoke') {
      dbx.revoked.push(token);
      dbx.tokens.delete(token);
    }
    // Content calls carry their arguments in the Dropbox-API-Arg header; RPC calls in a JSON body.
    const content = /^\/2\/files\/(upload|download|upload_session\/)/.test(path);
    let arg: Record<string, unknown> | null = null;
    if (content) {
      const header = req.headers['dropbox-api-arg'];
      if (typeof header !== 'string' || /[^\x20-\x7e]/.test(header)) return send(400, 'Dropbox-API-Arg must be ASCII JSON');
      arg = JSON.parse(header) as Record<string, unknown>;
      if (path !== '/2/files/download' && req.headers['content-type'] !== 'application/octet-stream') return send(400, 'Bad content type');
    } else if (body.byteLength) {
      if (req.headers['content-type'] !== 'application/json') return send(400, 'Bad content type');
      arg = JSON.parse(body.toString()) as Record<string, unknown>;
    }
    dbx.calls.push({ path, arg, token });
    const out = dbx.handle(path, account, arg, body);
    send(out.status, out.body, out.headers);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  dbx = new FakeDropbox();
});

/** In-memory storage for the tokens. */
class MemoryStorage {
  map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  clear() {
    this.map.clear();
  }
}

const REDIRECT = 'https://app.example/dropbox-redirect.html';

/** Signs `account` in through the real PKCE exchange against the stand-in. */
async function signedIn(account: string, now = () => 0): Promise<{ auth: DropboxAuth; storage: MemoryStorage }> {
  const storage = new MemoryStorage();
  const auth = new DropboxAuth({ appKey: () => 'app-key', api: base, storage: () => storage as unknown as Storage, now });
  const verifier = newVerifier();
  dbx.codes.set(`code-${account}`, { challenge: await codeChallenge(verifier), account, redirect: REDIRECT });
  await auth.exchange(`code-${account}`, verifier, REDIRECT);
  return { auth, storage };
}

const drive = (auth: DropboxTokens, options = {}) => new DropboxDrive(auth, { api: base, content: base, pollMs: 0, retryMs: 0, ...options });
const pdf = (text: string) => new Blob([`%PDF-1.7 ${text}`], { type: 'application/pdf' });
const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' });
const text = (b: ArrayBuffer) => new TextDecoder().decode(b);

// ---- Sign-in ----

test('the PKCE challenge is base64url(SHA-256(verifier)), as RFC 7636 works it out', async () => {
  // RFC 7636, appendix B.
  assert.equal(await codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const verifier = newVerifier();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await codeChallenge(verifier), createHash('sha256').update(verifier).digest('base64url'));
});

test('the sign-in address asks for a code with an S256 challenge, offline access and exactly the scopes needed', () => {
  const url = new URL(authorizeUrl({ appKey: 'app-key', redirectUri: REDIRECT, challenge: 'chal', state: 'st' }));
  assert.equal(url.origin + url.pathname, 'https://www.dropbox.com/oauth2/authorize');
  const p = url.searchParams;
  assert.deepEqual(
    [p.get('client_id'), p.get('response_type'), p.get('code_challenge'), p.get('code_challenge_method'), p.get('token_access_type'), p.get('redirect_uri'), p.get('state')],
    ['app-key', 'code', 'chal', 'S256', 'offline', REDIRECT, 'st'],
  );
  assert.deepEqual(p.get('scope')!.split(' ').sort(), ['account_info.read', 'files.content.read', 'files.content.write', 'files.metadata.read', 'files.metadata.write', 'sharing.read', 'sharing.write']);
  assert.equal(p.has('client_secret'), false);
});

test('a code is traded for tokens only with the verifier it was asked for with', async () => {
  const { auth, storage } = await signedIn('dbid:hana');
  assert.deepEqual(auth.user(), { accountId: 'dbid:hana', email: 'hana@example.com', name: 'Hana' });
  assert.equal(storage.length, 1);
  const other = new DropboxAuth({ appKey: () => 'app-key', api: base, storage: () => new MemoryStorage() as unknown as Storage });
  dbx.codes.set('code-x', { challenge: await codeChallenge(newVerifier()), account: 'dbid:sam', redirect: REDIRECT });
  await assert.rejects(other.exchange('code-x', newVerifier(), REDIRECT), DriveAuthError);
  assert.equal(other.user(), null);
});

test('a lapsed access token is refreshed once and the call retried; a token past its time is refreshed before use', async () => {
  let now = 0;
  const { auth } = await signedIn('dbid:hana', () => now);
  const d = drive(auth);
  const folder = await d.createFolder('Tower (redcolumn project)');
  const first = dbx.calls.at(-1)!.token;
  dbx.expired.add(first);
  const id = await d.shareWithLink(folder, 'reader');
  assert.match(id, /^dbx:\d+$/);
  const after = dbx.calls.filter((c) => c.path === '/2/sharing/share_folder');
  assert.equal(after.length, 1, 'the refused call is not counted by Dropbox, the retry is');
  assert.notEqual(after[0]!.token, first);
  // Four hours on (14400 s), the next call refreshes first rather than being refused.
  const before = after[0]!.token;
  now = 14_400_000;
  await d.list(id);
  assert.notEqual(dbx.calls.at(-1)!.token, before);
});

test('a revoked refresh token signs out; sign-out revokes the access token', async () => {
  const { auth, storage } = await signedIn('dbid:hana');
  dbx.expired.add([...dbx.tokens.keys()][0]!);
  dbx.refreshTokens.clear();
  await assert.rejects(drive(auth).createFolder('X'), DriveAuthError);
  assert.equal(auth.user(), null);
  assert.equal(storage.length, 0);

  const again = await signedIn('dbid:sam');
  const token = [...dbx.tokens.entries()].find(([, a]) => a === 'dbid:sam')![0];
  await again.auth.revoke();
  assert.deepEqual(dbx.revoked, [token]);
  assert.equal(again.storage.length, 0);
});

// ---- Files ----

test('a Project folder is made in /redcolumn and shared; files go up, list (across pages) and come back', async () => {
  dbx.asyncShare = true;
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  const folder = await d.createFolder('Tower (redcolumn project)');
  assert.deepEqual(dbx.calls.at(-1)!.arg, { path: '/redcolumn/Tower (redcolumn project)', autorename: true });
  const id = await d.shareWithLink(folder, 'reader');
  // The share job reported "in progress" once, then completed.
  assert.equal(dbx.calls.filter((c) => c.path === '/2/sharing/check_share_job_status').length, 2);
  assert.equal(id, 'dbx:100');
  // The link is for the folder's members, to view.
  assert.deepEqual(dbx.shared.get('100')!.links.map((l) => [l.audience, l.access]), [['members', 'viewer']]);

  const a = await d.createFile(id, 'A-101.pdf', 'application/pdf', pdf('one'), {});
  const b = await d.createFile(id, 'a-101.PDF', 'application/pdf', pdf('two'), {});
  assert.equal(b.name, 'a-101 (1).PDF', 'a new file never replaces another of the same name');
  assert.equal(dbx.calls.find((c) => c.path === '/2/files/upload')!.arg && (dbx.calls.find((c) => c.path === '/2/files/upload')!.arg as { path: string }).path, 'ns:100/A-101.pdf');
  for (let i = 0; i < 4; i++) await d.createFile(id, `n${i}.pdf`, 'application/pdf', pdf(String(i)), {});
  const listed = await d.list(id);
  assert.equal(listed.length, 6, 'six files over two pages of four');
  assert.equal(dbx.calls.filter((c) => c.path === '/2/files/list_folder/continue').length, 1);
  const first = listed.find((f) => f.id === a.id)!;
  assert.deepEqual([first.mimeType, first.size, first.properties.nbRole], ['application/pdf', '%PDF-1.7 one'.length, 'document']);
  assert.equal(text(await d.download(a.id)), '%PDF-1.7 one');
});

test('a JSON file keeps its properties inside, hidden from readers, and they round trip', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  const id = await d.shareWithLink(await d.createFolder('P'), 'reader');
  const f = await d.createFile(id, 'manifest.json', 'application/json', json({ v: 1, name: 'Tower' }), { nbRole: 'manifest' });
  const stored = JSON.parse(dbx.nodes.get(f.id)!.body.toString()) as Record<string, unknown>;
  assert.deepEqual(stored, { v: 1, name: 'Tower', _nb: { nbRole: 'manifest' } });
  // A second reader (no cache) sees the properties on the listing and the body without them.
  const fresh = drive(auth);
  const [listed] = await fresh.list(id);
  assert.deepEqual(listed!.properties, { nbRole: 'manifest' });
  assert.deepEqual(JSON.parse(text(await fresh.download(f.id))), { v: 1, name: 'Tower' });
  const v2 = await fresh.updateProperties(f.id, { nbSeen: '5' });
  assert.notEqual(v2, listed!.version);
  assert.deepEqual(JSON.parse(dbx.nodes.get(f.id)!.body.toString()), { v: 1, name: 'Tower', _nb: { nbRole: 'manifest', nbSeen: '5' } });
  await fresh.updateContent(f.id, json({ v: 1, name: 'Tower 2' }));
  assert.deepEqual(JSON.parse(dbx.nodes.get(f.id)!.body.toString()), { v: 1, name: 'Tower 2', _nb: { nbRole: 'manifest', nbSeen: '5' } });
});

test('replacing a file names the rev it replaces: a change made meanwhile is a conflict, not overwritten', async () => {
  const { auth } = await signedIn('dbid:hana');
  const one = drive(auth);
  const id = await one.shareWithLink(await one.createFolder('P'), 'reader');
  const f = await one.createFile(id, 'rec-a.json', 'application/json', json({ entries: [] }), { nbRole: 'record' });
  const two = drive(auth);
  await two.list(id);
  await two.updateContent(f.id, json({ entries: ['from two'] }));
  const update = dbx.calls.at(-1)!.arg as { mode: { '.tag': string; update: string }; autorename: boolean };
  assert.deepEqual([update.mode['.tag'], update.mode.update, update.autorename], ['update', f.version, false]);
  await assert.rejects(one.updateContent(f.id, json({ entries: ['from one'] })), (err: unknown) => err instanceof DropboxError && /conflict/.test(err.summary) && /changed in Dropbox/.test(err.message));
  assert.deepEqual(JSON.parse(dbx.nodes.get(f.id)!.body.toString()).entries, ['from two']);
});

test('only lock files can be deleted; one already gone counts as deleted', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  const id = await d.shareWithLink(await d.createFolder('P'), 'reader');
  const doc = await d.createFile(id, 'A.pdf', 'application/pdf', pdf('a'), {});
  const lock = await d.createFile(id, 'lock-f1-x.json', 'application/json', json({ by: 'Hana' }), { nbRole: 'lock' });
  await assert.rejects(d.remove(doc.id), /only deletes its own lock files/);
  await assert.rejects(d.remove('id:never-listed'), /only deletes its own lock files/);
  assert.ok(dbx.nodes.has(doc.id));
  const again = drive(auth);
  await again.list(id);
  await d.remove(lock.id);
  assert.equal(dbx.nodes.has(lock.id), false);
  await again.remove(lock.id);
});

test('a big file goes up through an upload session in pieces', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth, { simpleUploadMax: 10, chunk: 4 });
  const id = await d.shareWithLink(await d.createFolder('P'), 'reader');
  const bytes = '%PDF-1.7 0123456789';
  const f = await d.createFile(id, 'big.pdf', 'application/pdf', new Blob([bytes], { type: 'application/pdf' }), {});
  assert.equal(dbx.nodes.get(f.id)!.body.toString(), bytes);
  // 19 bytes in 4-byte pieces: start (4), three appends (12), finish with the last 3.
  assert.deepEqual(
    dbx.calls.filter((c) => c.path.startsWith('/2/files/upload_session')).map((c) => c.path.split('/').pop()),
    ['start', 'append_v2', 'append_v2', 'append_v2', 'finish'],
  );
});

test('"too many requests" is waited out as Dropbox asks, then the call goes through', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  dbx.throttle = '0';
  const folder = await d.createFolder('P');
  assert.ok(folder.startsWith('id:'));
  assert.equal(dbx.calls.filter((c) => c.path === '/2/files/create_folder_v2').length, 1);
});

test('a write refused as too_many_write_operations is retried, as Dropbox\'s API spec says to', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  dbx.refuse = 'path/too_many_write_operations/..';
  const folder = await d.createFolder('P');
  assert.ok(folder.startsWith('id:'));
  // One folder made (the refused call never reached it).
  assert.equal(dbx.calls.filter((c) => c.path === '/2/files/create_folder_v2').length, 1);
});

test('sharing from an account whose email is not verified says so, rather than "not allowed"', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  const folder = await d.createFolder('P');
  dbx.refuse = 'email_unverified/..';
  await assert.rejects(d.shareWithLink(folder, 'reader'), /email address is not verified/);
});

// ---- Sharing ----

test('members are invited by email and listed with their access, with the folder link; the owner changes and removes them', async () => {
  const { auth } = await signedIn('dbid:hana');
  const d = drive(auth);
  const id = await d.shareWithLink(await d.createFolder('P'), 'reader');
  await d.shareWithUser(id, 'sam@example.com', 'Join us', 'writer');
  await d.shareWithUser(id, 'lee@example.com', 'Join us');
  const invite = dbx.calls.find((c) => c.path === '/2/sharing/add_folder_member')!.arg as { members: { access_level: { '.tag': string } }[]; custom_message: string };
  assert.deepEqual([invite.members[0]!.access_level['.tag'], invite.custom_message], ['editor', 'Join us']);
  const people = await d.listPermissions(id);
  assert.deepEqual(
    people.map((p) => [p.id, p.kind, p.name, p.email, p.role]),
    [
      ['user:dbid:hana', 'owner', 'Hana', 'hana@example.com', 'owner'],
      ['user:dbid:sam', 'user', 'Sam', 'sam@example.com', 'writer'],
      // Without a role an invitation only lets someone read.
      ['email:lee@example.com', 'user', 'lee@example.com', 'lee@example.com', 'reader'],
      [people[3]!.id, 'link', 'Members of the folder, with the link', undefined, 'reader'],
    ],
  );
  await d.setPermissionRole(id, 'user:dbid:sam', 'reader');
  assert.equal(dbx.shared.get('100')!.members.get('dbid:sam'), 'viewer');
  await d.setPermissionRole(id, 'email:lee@example.com', 'writer');
  assert.equal(dbx.shared.get('100')!.invitees.get('lee@example.com'), 'editor');
  await d.removePermission(id, 'email:lee@example.com');
  await d.removePermission(id, people[3]!.id);
  assert.deepEqual((await d.listPermissions(id)).map((p) => p.id), ['user:dbid:hana', 'user:dbid:sam']);
});

test('someone not invited cannot open the folder; a viewer cannot write to it', async () => {
  const hana = drive((await signedIn('dbid:hana')).auth);
  const id = await hana.shareWithLink(await hana.createFolder('P'), 'reader');
  const sam = drive((await signedIn('dbid:sam')).auth);
  await assert.rejects(sam.list(id), (err: unknown) => err instanceof DriveForbiddenError && /not been invited/.test(err.message));
  await hana.shareWithUser(id, 'sam@example.com', '', 'reader');
  await sam.list(id);
  assert.ok(dbx.shared.get('100')!.mounts.has('dbid:sam'), 'the folder is added to the member’s Dropbox');
  await assert.rejects(sam.createFile(id, 'x.pdf', 'application/pdf', pdf('x'), {}), DriveForbiddenError);
});

test('a Dropbox link to the folder opens the Project for a member', async () => {
  const hana = drive((await signedIn('dbid:hana')).auth);
  const id = await hana.shareWithLink(await hana.createFolder('P'), 'reader');
  const url = dbx.shared.get('100')!.links[0]!.url;
  assert.equal(parseDropboxLink(url), url);
  assert.equal(parseDropboxLink('https://example.com/scl/fo/x'), null);
  assert.equal(await hana.idFromLink(url), id);
  const sam = drive((await signedIn('dbid:sam')).auth);
  await assert.rejects(sam.idFromLink(url), /not been invited/);
});

// ---- A Project on Dropbox ----

test('a Project on Dropbox: a member checks a file out, the owner sees the lock, and the check-in releases it', async () => {
  const opts = { authorize: async () => {}, markupPollMs: 0 };
  const hanaDrive = drive((await signedIn('dbid:hana')).auth);
  const owner = await Project.create(hanaDrive, 'Tower', { name: 'hana@example.com', email: 'hana@example.com' }, opts);
  assert.match(owner.id, /^dbx:\d+$/);
  const file = await owner.addFile('A-101.pdf', null, new TextEncoder().encode('%PDF-1.7 one').buffer as ArrayBuffer);
  await owner.invite('sam@example.com', 'editor');

  const member = await Project.open(drive((await signedIn('dbid:sam')).auth), owner.id, { name: 'sam@example.com', email: 'sam@example.com' }, opts);
  assert.deepEqual([owner.level, member.level], ['owner', 'editor']);
  assert.deepEqual(member.getSnapshot().files.map((f) => [f.name, f.revisions.length]), [['A-101.pdf', 1]]);

  await member.checkOut(file.id);
  await owner.poll();
  assert.equal(owner.getSnapshot().files[0]!.checkout?.by, 'sam@example.com');
  await assert.rejects(owner.checkOut(file.id), CheckedOutError);

  const rev = await member.checkIn(file.id, new TextEncoder().encode('%PDF-1.7 two').buffer as ArrayBuffer, 'Revised');
  assert.equal(rev.n, 2);
  await owner.poll();
  const seen = owner.getSnapshot().files[0]!;
  assert.deepEqual([seen.checkout, seen.revisions.length], [null, 2]);
  assert.equal(text((await owner.download(file.id)).bytes), '%PDF-1.7 two');
  // The lock file is gone from the folder.
  assert.equal([...dbx.nodes.values()].filter((n) => n.name.startsWith('lock-')).length, 0);
  // Reopened by its owner, the Project still knows them as owner.
  const again = await Project.open(drive((await signedIn('dbid:hana')).auth), owner.id, { name: 'hana@example.com', email: 'hana@example.com' }, opts);
  assert.equal(again.level, 'owner');
  for (const p of [owner, member, again]) p.close();
});

test('the Dropbox sign-in wait (Preferences) is how long an unanswered sign-in window is waited for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = redirectAnswer('state-1', 3 * 60_000);
  const seen: { error?: unknown } = {};
  answer.done.catch((err) => (seen.error = err));
  t.mock.timers.tick(3 * 60_000 - 1);
  await Promise.resolve();
  assert.ok(!('error' in seen), 'still waiting just before 3 minutes');
  t.mock.timers.tick(1);
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(seen.error instanceof DriveAuthError, 'given up at 3 minutes');
  answer.stop();
});
