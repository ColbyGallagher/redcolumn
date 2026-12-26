/**
 * The desktop app's Microsoft Graph broker (docs/SECURITY-HARDENING.md, E2). The page never holds a
 * Microsoft token: it asks the main process to make each Graph call, and the main process attaches
 * the token here, after checking the call against the same rules the web app keeps for itself:
 *
 * - only https://graph.microsoft.com/v1.0 is ever sent the token (3.6);
 * - a call asks for the app folder alone, unless it manages sharing (the person's OneDrive) or
 *   reaches into someone else's drive or a sharing link (also files shared with them) (3.4, 3.5);
 * - the address is read once (`classify`) and the access level, the allowed calls and deletes all
 *   follow from that one reading. A sharing call (link, invitation, permissions) must have exactly the
 *   shape the app makes, with plain drive and item IDs, and anything escaped or odd in any address
 *   (escapes, dot segments, backslashes, parentheses, trailing slashes, namespace-qualified or
 *   `grant` actions) is refused. In a drive that is not the
 *   person's own (a SharePoint library) it may use the wider access that reaches it; in their own
 *   drive it never does;
 * - only the app's own lock files, and session folders in the person's own app folder, are deleted,
 *   plus link and sharing permissions (4.3).
 *
 * A script injected into the page could still ask for these calls, but only these, and it cannot
 * take a token away to use anywhere else.
 */

export const GRAPH_ROOT = 'https://graph.microsoft.com/v1.0/';
export const ACCESS_LEVELS = [['Files.ReadWrite.AppFolder'], ['Files.ReadWrite'], ['Files.ReadWrite.All']] as const;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Request headers passed on to Graph; anything else (an Authorization header above all) is dropped. */
const REQUEST_HEADERS = ['content-type', 'prefer', 'if-match'];
/** Response headers handed back to the page. */
const RESPONSE_HEADERS = ['content-type', 'location', 'retry-after', 'etag'];
const REMOVABLE = /^lock-[^/\\]+\.json$/i;
const SESSION_MANIFEST = 'session.json';

export interface GraphRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  /** The access level the page asks for: 0 (app folder), 1 (the OneDrive), 2 (also shared files). */
  level: number;
}

export interface GraphReply {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Uint8Array;
  /** Set when there is no token for that level without a sign-in. */
  authNeeded?: boolean;
}

/** A Graph token for these scopes without a sign-in window, or null when one is needed. */
export type TokenSource = (scopes: string[]) => Promise<string | null>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const encoder = new TextEncoder();
function refuse(status: number, message: string): GraphReply {
  return { status, statusText: 'Refused', headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify({ error: { code: 'refusedByApp', message } })) };
}

/** A drive, item or share ID as Graph writes it (letters, digits, `!`, `_`, `-`): no dots, escapes, slashes or colons. */
const ID = /^[A-Za-z0-9!_-]{1,128}$/;
/** A permission ID: the same, plus the `=` padding some carry. */
const PERMISSION_ID = /^[A-Za-z0-9!_=-]{1,256}$/;
/** A file name in a path address (`items/{id}:/{name}:`): what encodeURIComponent writes, optionally closed by a colon. */
const NAME = /^[A-Za-z0-9!_~.*'()%-]{1,1500}:?$/;
/** Characters a path segment may hold at all; everything else (`;` matrix parameters, `|`, braces, spaces...) is refused. */
const SEGMENT = /^[A-Za-z0-9!_=~.,:$@*'()%+-]{1,1500}$/;
/** Query parameters the app sends or Graph hands back in `@odata.nextLink`. */
const QUERY_KEYS = new Set(['$select', '$top', '$skip', '$skiptoken', '$orderby', '@microsoft.graph.conflictBehavior']);
const QUERY_VALUE = /^[A-Za-z0-9,._~%=+!*-]{0,2000}$/;
/** Words that make a path segment a sharing action, however it is dressed up (`microsoft.graph.createLink`, `createLink.`, `grant`). */
const SHARING_SEGMENT = /^(?:microsoft\.graph\..*|createlink|invite|grant|permissions?)$/;
/** Used only to choose the refusal message. */
const SHARING_WORD = /createlink|invite|permission|grant|microsoft\.graph/i;

/**
 * What a Graph call is. The address is read ONCE, here, and both the access level and the list of
 * allowed calls come from this one answer, so they cannot disagree about what a path is:
 *
 * - `sharing-createLink | sharing-invite | sharing-permissions | sharing-permission`: exactly
 *   `/drives/{drive}/items/{item}/createLink | invite | permissions [/{id}]` (POST, POST, GET,
 *   PATCH or DELETE). A sharing action reached any other way (a trailing slash, a
 *   namespace-qualified `microsoft.graph.createLink`, `permissions('id')`, `/permissions/{id}/grant`,
 *   under `/shares`, a different letter case) is not one of these and is refused outright.
 * - `share-item`: `/shares/{id}/driveItem`, a link to a folder someone shared.
 * - `drive-item`: the item calls the app makes on a drive (the item, its `children`, `content` and
 *   `createUploadSession`, and the same through a `:/{name}:` path address).
 * - `approot`: `/me/drive/special/approot`.
 * - `other`: anything else Graph would answer; it never gets more than the app folder.
 */
export type CallKind = 'sharing-createLink' | 'sharing-invite' | 'sharing-permissions' | 'sharing-permission' | 'share-item' | 'drive-item' | 'approot' | 'other';
export interface Call {
  kind: CallKind;
  /** The drive the call names (sharing and drive-item calls). */
  drive?: string;
  /** The item, when the call is on the item alone (`/drives/{drive}/items/{item}`). */
  item?: string;
}
export type Classified = { call: Call } | { refusal: 'address' | 'sharing' | 'method' };

const SHARING_METHODS: Record<string, readonly string[]> = {
  'sharing-createLink': ['POST'],
  'sharing-invite': ['POST'],
  'sharing-permissions': ['GET'],
  'sharing-permission': ['PATCH', 'DELETE'],
};

function validQuery(search: string, call: Call, method: string): boolean {
  if (!search) return true;
  // Sharing calls take no query, except the field list on the list of permissions.
  if (call.kind === 'sharing-permissions') return method === 'GET' && /^\?\$select=[A-Za-z0-9,]{1,300}$/.test(search);
  if (call.kind.startsWith('sharing-')) return false;
  const pairs = search.slice(1).split('&');
  return pairs.every((pair) => {
    const eq = pair.indexOf('=');
    return eq > 0 && QUERY_KEYS.has(pair.slice(0, eq)) && QUERY_VALUE.test(pair.slice(eq + 1));
  });
}

/**
 * Reads the request address and method as sent (never decoded) into one {@link Call}, or says why it
 * is refused. Refused outright: anything but plain printable ASCII, backslashes, fragments, a bare `?`,
 * any host but https://graph.microsoft.com (no user, port or other letter case), any path outside
 * `/v1.0/` (dot segments are refused, not resolved), empty segments (`//`, a trailing slash), `;`,
 * parentheses, escapes (`%`) anywhere but in a file name, and a sharing action that is not exactly one
 * of the app's.
 */
export function classify(url: string, method: string): Classified {
  const deny = (): Classified => ({ refusal: typeof url === 'string' && SHARING_WORD.test(safeDecode(url)) ? 'sharing' : 'address' });
  if (typeof url !== 'string' || url.length > 4096 || !/^[\x21-\x7e]+$/.test(url) || !url.startsWith(GRAPH_ROOT) || url.includes('\\') || url.includes('#') || url.endsWith('?')) return deny();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return deny();
  }
  // The parser must have changed nothing: what is checked here is exactly what is sent.
  if (u.protocol !== 'https:' || u.hostname !== 'graph.microsoft.com' || u.username || u.password || u.port || u.href !== url) return deny();
  const segments = u.pathname.slice('/v1.0/'.length).split('/');
  if (segments.some((s) => !SEGMENT.test(s) || /^\.+$/.test(s))) return deny();
  const call = shapeOf(segments);
  if (!call) return deny();
  // A sharing word in any other place (a trailing action, `/grant`, `microsoft.graph.createLink`, under /shares) is never allowed.
  if (!call.kind.startsWith('sharing-') && segments.some((s) => SHARING_SEGMENT.test(s.replace(/[:.]+$/, '').toLowerCase()))) return { refusal: 'sharing' };
  if (call.kind.startsWith('sharing-') && !SHARING_METHODS[call.kind]!.includes(method)) return { refusal: 'sharing' };
  if (!validQuery(u.search, call, method)) return deny();
  return { call };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Escapes are only for file names, and never for a dot, slash, backslash or another escape. */
function plainName(name: string): boolean {
  if (!NAME.test(name)) return false;
  for (const m of name.matchAll(/%(.{0,2})/g)) {
    const hex = m[1]!;
    if (!/^[0-9A-Fa-f]{2}$/.test(hex) || /^(2[eEfF]|5[cC])$/.test(hex)) return false;
    // A literal percent sign is %25; what follows it may not spell another dot, slash, backslash or escape.
    if (hex === '25' && /^(2[eEfF]|5[cC]|25)/.test(name.slice((m.index ?? 0) + 3, (m.index ?? 0) + 5))) return false;
  }
  return true;
}

/** The call a path is, or null when it holds an escape where none is allowed. */
function shapeOf(s: string[]): Call | null {
  // Escapes, parentheses (`permissions('id')`), quotes and stars belong only in a file name, in a path address.
  const named = s[0] === 'drives' && s[2] === 'items' && !!s[3]?.endsWith(':') && s[4] !== undefined && plainName(s[4]) ? 4 : -1;
  if (s.some((seg, i) => i !== named && /[()'*%]/.test(seg))) return null;
  if (s[0] === 'me' && s[1] === 'drive' && s[2] === 'special' && s[3] === 'approot' && s.length === 4) return { kind: 'approot' };
  if (s[0] === 'shares' && s.length === 3 && ID.test(s[1]!) && s[2] === 'driveItem') return { kind: 'share-item' };
  if (s[0] === 'drives' && s[2] === 'items' && s.length >= 4 && ID.test(s[1]!)) {
    const drive = s[1]!;
    if (ID.test(s[3]!)) {
      const tail = s.slice(4);
      if (tail.length === 0) return { kind: 'drive-item', drive, item: s[3]! };
      if (tail.length === 1) {
        if (tail[0] === 'createLink') return { kind: 'sharing-createLink', drive };
        if (tail[0] === 'invite') return { kind: 'sharing-invite', drive };
        if (tail[0] === 'permissions') return { kind: 'sharing-permissions', drive };
        if (tail[0] === 'children' || tail[0] === 'content' || tail[0] === 'createUploadSession') return { kind: 'drive-item', drive };
      }
      if (tail.length === 2 && tail[0] === 'permissions' && PERMISSION_ID.test(tail[1]!)) return { kind: 'sharing-permission', drive };
      return { kind: 'other' };
    }
    // A path address: /drives/{drive}/items/{item}:/{name}[:[/content | /createUploadSession]]
    if (s[3]!.endsWith(':') && ID.test(s[3]!.slice(0, -1)) && s.length >= 5 && plainName(s[4]!)) {
      const tail = s.slice(5);
      if (tail.length === 0) return { kind: 'drive-item', drive };
      if (tail.length === 1 && s[4]!.endsWith(':') && (tail[0] === 'content' || tail[0] === 'createUploadSession')) return { kind: 'drive-item', drive };
    }
  }
  return { kind: 'other' };
}

export class GraphBroker {
  private own: Promise<{ driveId: string; rootId: string }> | null = null;
  /** Counts sign-outs, so a lookup started before one can never answer for the next person. */
  private generation = 0;
  private token: TokenSource;
  private fetchFn: Fetch;

  constructor(token: TokenSource, fetchFn: Fetch = (url, init) => fetch(url, init)) {
    this.token = token;
    this.fetchFn = fetchFn;
  }

  /** Forgets what it learned about the signed-in person (after signing out). */
  reset() {
    this.own = null;
    this.generation++;
  }

  async request(req: GraphRequest): Promise<GraphReply> {
    // Method names are matched exactly (upper case), here and in every check below.
    const method = req.method === undefined || req.method === null ? 'GET' : req.method;
    if (typeof method !== 'string' || !METHODS.has(method)) return refuse(400, 'That request is not allowed.');
    const classified = classify(req.url, method);
    if ('refusal' in classified) return refuse(400, classified.refusal === 'sharing' ? 'That sharing request is not allowed.' : 'Only Microsoft Graph can be reached this way.');
    const { call } = classified;
    const level = Number.isInteger(req.level) && req.level >= 0 && req.level < ACCESS_LEVELS.length ? req.level : -1;
    if (level < 0) return refuse(400, 'That access level is not known.');
    const most = await this.mostFor(call);
    if (level > most) return refuse(403, 'That call does not need more than the app folder.');
    if (method === 'DELETE') {
      const why = await this.deleteRefusal(call, level);
      if (why) return refuse(403, why);
    }
    const token = await this.token([...ACCESS_LEVELS[level]!]);
    if (!token) return { ...refuse(401, 'Sign in to Microsoft.'), authNeeded: true };
    const headers = new Headers();
    for (const name of REQUEST_HEADERS) {
      const value = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
      if (typeof value === 'string') headers.set(name, value);
    }
    headers.set('authorization', `Bearer ${token}`);
    const body = req.body instanceof Uint8Array && method !== 'GET' && method !== 'DELETE' ? req.body : undefined;
    let res = await this.fetchFn(req.url, { method, headers, body: body as BodyInit | undefined, cache: 'no-store', redirect: 'manual' });
    // File content redirects to a pre-authorised download address, which is fetched without the token.
    const location = res.headers.get('location');
    if (method === 'GET' && res.status >= 300 && res.status < 400 && location && /^https:\/\//i.test(location)) res = await this.fetchFn(location, { cache: 'no-store', redirect: 'follow' });
    const out: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const value = res.headers.get(name);
      if (value !== null) out[name] = value;
    }
    return { status: res.status, statusText: res.statusText, headers: out, body: new Uint8Array(await res.arrayBuffer()) };
  }

  /** The widest level a call of this kind may use. Anything not recognised gets the app folder alone. */
  private async mostFor(call: Call): Promise<number> {
    switch (call.kind) {
      case 'share-item':
        return 2;
      case 'sharing-createLink':
      case 'sharing-invite':
      case 'sharing-permissions':
      case 'sharing-permission': {
        // Sharing in the person's own drive needs only their OneDrive; in another (a SharePoint library) the access that reaches it.
        // When the own drive cannot be learned, the narrower answer stands.
        const own = await this.ownDrive().catch(() => null);
        return own && call.drive!.toLowerCase() !== own.driveId.toLowerCase() ? 2 : 1;
      }
      case 'drive-item': {
        const own = await this.ownDrive().catch(() => null);
        return own && call.drive!.toLowerCase() !== own.driveId.toLowerCase() ? 2 : 0;
      }
      default:
        return 0;
    }
  }

  /** Why a delete is refused, or null when it is one the app makes. */
  private async deleteRefusal(call: Call, level: number): Promise<string | null> {
    if (call.kind === 'sharing-permission') return null;
    if (call.kind !== 'drive-item' || !call.item) return 'redcolumn only deletes its own files.';
    const driveId = call.drive!;
    const itemId = call.item;
    const item = await this.get(`drives/${driveId}/items/${itemId}?$select=id,name,file,folder,parentReference`, level);
    if (!item) return null; // Already gone: the delete will say so.
    if (item.file) return REMOVABLE.test(String(item.name ?? '')) ? null : 'redcolumn only deletes its own lock files.';
    const own = await this.ownDrive().catch(() => null);
    const inAppFolder = !!own && driveId.toLowerCase() === own.driveId.toLowerCase() && item.parentReference?.id === own.rootId;
    if (!inAppFolder) return 'redcolumn only removes session folders it made in your OneDrive.';
    const manifest = await this.get(`drives/${driveId}/items/${itemId}:/${SESSION_MANIFEST}?$select=id`);
    return manifest ? null : 'redcolumn only removes session folders it made in your OneDrive.';
  }

  private ownDrive(): Promise<{ driveId: string; rootId: string }> {
    if (this.own) return this.own;
    const generation = this.generation;
    const lookup = this.get('me/drive/special/approot?$select=id,parentReference').then((root) => {
      if (generation !== this.generation) throw new Error('The sign-in changed while OneDrive was asked.');
      if (!root?.parentReference?.driveId) throw new Error('OneDrive did not say where the app folder is.');
      return { driveId: String(root.parentReference.driveId), rootId: String(root.id) };
    });
    this.own = lookup;
    // Only a failed lookup that is still the current one is forgotten: a newer one may have replaced it.
    lookup.catch(() => {
      if (this.own === lookup) this.own = null;
    });
    return lookup;
  }

  /** A Graph read at an access level (null on 404). */
  private async get(relative: string, level = 0): Promise<{ id?: string; name?: string; file?: unknown; folder?: unknown; parentReference?: { driveId?: string; id?: string } } | null> {
    const token = await this.token([...ACCESS_LEVELS[level]!]);
    if (!token) throw new Error('Sign in to Microsoft.');
    const res = await this.fetchFn(`${GRAPH_ROOT}${relative}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store', redirect: 'error' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`OneDrive answered ${res.status}.`);
    return (await res.json()) as never;
  }
}
