import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A stand-in Glean instance for tests (unit and end to end), built from the request and response
 * shapes in Glean's client and platform OpenAPI specs (client_rest.yaml, platform.yaml):
 * POST /rest/api/v1/chat with streamed newline-delimited ChatResponse lines, the agent lists
 * POST /api/agents/search (paged) and the older POST /rest/api/v1/agents/search, and the OAuth
 * authorization server (/.well-known/oauth-authorization-server, /oauth/register with RFC 7592
 * client configuration, /oauth/authorize, /oauth/token). No Glean account was available to
 * record real traffic.
 */

export interface MockChatRequest {
  messages: { author: string; messageType?: string; fragments: { text?: string }[] }[];
  agentConfig?: { agent?: string };
  agentId?: string;
  stream?: boolean;
  [key: string]: unknown;
}

/** A scripted answer: the reply text, or a status to fail with. */
export type MockAnswer = string | { status: number; retryAfter?: string; body?: string } | { error: string };

export interface MockGleanOptions {
  /** Tokens accepted as `Authorization: Bearer`. */
  tokens?: string[];
  /** Answers in order; when they run out, the reply repeats the last user message. */
  answers?: MockAnswer[];
  /** Characters per streamed text fragment. */
  chunk?: number;
  agents?: MockAgent[];
  /** False: the instance predates the Platform API, and /api/agents/search is 404. */
  platformAgents?: boolean;
  /** Agents per page of /api/agents/search when the request does not say. */
  agentPageSize?: number;
  /** False: registration gives no RFC 7592 registration_client_uri or registration_access_token. */
  clientManagement?: boolean;
  /** False: the instance takes no chat files (uploadchatfiles answers 403). */
  uploads?: boolean;
  /** The discovery document's scopes_supported (a real instance lists lower-case names). */
  scopesSupported?: string[];
}

export interface MockAgent {
  agent_id: string;
  name: string;
  description?: string;
  is_draft?: boolean;
  trigger?: { type: 'CHAT_MESSAGE' | 'INPUT_FORM' | 'CONTENT_TRIGGER' };
}

export interface MockGlean {
  origin: string;
  /** Every chat request body, in order. */
  chats: MockChatRequest[];
  answers: MockAnswer[];
  /** OAuth: clients registered, and the token the code exchange gives. */
  registered: Record<string, unknown>[];
  tokenRequests: URLSearchParams[];
  /** Agent list requests: which endpoint, and the body. */
  agentRequests: { path: string; body: Record<string, unknown> }[];
  /** Files uploaded for chat (uploadchatfiles): each part's file name, type and size, by request. */
  uploads: { name: string; type: string; bytes: number }[][];
  /** While set, chat replies wait for this promise (to see the chat waiting). */
  hold: Promise<void> | null;
  /** Forgets a registered client, as an admin removing the app would. */
  revokeClient(clientId: string): void;
  /** Tokens accepted right now; delete one to make it expire. */
  tokens: Set<string>;
  close(): Promise<void>;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, accept',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-expose-headers': 'retry-after',
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (text += chunk));
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...CORS, ...headers });
  res.end(JSON.stringify(value));
}

/** Text of the most recent USER message (messages are most recent first). */
export function lastUserText(request: MockChatRequest): string {
  const message = request.messages.find((m) => m.author === 'USER');
  return (message?.fragments ?? []).map((f) => f.text ?? '').join('');
}

export async function startMockGlean(options: MockGleanOptions = {}): Promise<MockGlean> {
  const tokens = new Set(options.tokens ?? ['test-token']);
  const chunk = options.chunk ?? 6;
  const agents = options.agents ?? [{ agent_id: 'mho4lwzylcozgoc2', name: 'HR Policy Agent', description: 'This agent answers questions about the current company HR policies.' }];
  const clients = new Map<string, { redirectUris: string[]; accessToken: string }>();
  const state: MockGlean = {
    origin: '',
    chats: [],
    answers: [...(options.answers ?? [])],
    registered: [],
    tokenRequests: [],
    agentRequests: [],
    uploads: [],
    hold: null,
    revokeClient: (clientId) => void clients.delete(clientId),
    tokens,
    close: async () => undefined,
  };
  const codes = new Map<string, string>();
  const pageSize = options.agentPageSize ?? 100;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: state.origin,
        authorization_endpoint: `${state.origin}/oauth/authorize`,
        token_endpoint: `${state.origin}/oauth/token`,
        registration_endpoint: `${state.origin}/oauth/register`,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: options.scopesSupported ?? ['chat', 'search', 'agents', 'offline_access'],
      });
    }
    const body = req.method === 'POST' ? await readBody(req) : '';
    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      const client = JSON.parse(body) as Record<string, unknown>;
      state.registered.push(client);
      const clientId = `client-${state.registered.length}`;
      const accessToken = `registration-${state.registered.length}`;
      clients.set(clientId, { redirectUris: (client.redirect_uris as string[]) ?? [], accessToken });
      const management = options.clientManagement === false ? {} : { registration_client_uri: `${state.origin}/oauth/register/${clientId}`, registration_access_token: accessToken };
      return json(res, 201, { ...client, client_id: clientId, ...management });
    }
    if (url.pathname.startsWith('/oauth/register/') && req.method === 'GET') {
      // RFC 7592 read: 401 when the client (and so its token) is gone.
      const client = clients.get(decodeURIComponent(url.pathname.slice('/oauth/register/'.length)));
      if (!client || req.headers.authorization !== `Bearer ${client.accessToken}`) return json(res, 401, { error: 'invalid_token' });
      return json(res, 200, { redirect_uris: client.redirectUris });
    }
    if (url.pathname === '/oauth/authorize') {
      const client = clients.get(url.searchParams.get('client_id') ?? '');
      const redirect = url.searchParams.get('redirect_uri') ?? '';
      // A registered client must come back to the exact URI it registered (RFC 6749 3.1.2.3).
      if (client && !client.redirectUris.includes(redirect)) return json(res, 400, { error: 'invalid_request', error_description: 'redirect_uri does not match' });
      const back = new URL(redirect);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      if (!client) {
        back.searchParams.set('error', 'unauthorized_client');
        res.writeHead(302, { location: back.href });
        res.end();
        return;
      }
      // Signs the person straight in: redirects back with a code tied to the PKCE challenge.
      const code = `code-${codes.size + 1}`;
      codes.set(code, url.searchParams.get('code_challenge') ?? '');
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.href });
      res.end();
      return;
    }
    if (url.pathname === '/oauth/token') {
      const form = new URLSearchParams(body);
      state.tokenRequests.push(form);
      if (!clients.has(form.get('client_id') ?? '')) return json(res, 401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        const challenge = codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (!challenge || createHash('sha256').update(verifier).digest('base64url') !== challenge) return json(res, 400, { error: 'invalid_grant' });
      } else if (form.get('grant_type') !== 'refresh_token' || form.get('refresh_token') !== 'oauth-refresh-1') return json(res, 400, { error: 'invalid_grant' });
      const access = form.get('grant_type') === 'refresh_token' ? 'oauth-access-2' : 'oauth-access-1';
      tokens.add(access);
      return json(res, 200, { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: 'oauth-refresh-1', scope: 'chat agents offline_access' });
    }
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !tokens.has(auth.slice(7))) return json(res, 401, { message: 'Not authorized' });
    const named = (request: { name?: unknown }) => agents.filter((a) => a.name.toLowerCase().includes(typeof request.name === 'string' ? request.name.toLowerCase() : ''));
    // Only chat-message agents take `messages` (Agent.capabilities['ap.io.messages']).
    const withCapabilities = (a: MockAgent) => ({ ...a, capabilities: { 'ap.io.messages': (a.trigger?.type ?? 'CHAT_MESSAGE') === 'CHAT_MESSAGE', 'ap.io.streaming': true } });
    // The Client API's Agent has no trigger or is_draft (SearchAgentsResponse).
    const legacyAgent = (a: MockAgent) => {
      const { trigger: _trigger, is_draft: _draft, ...rest } = withCapabilities(a);
      return rest;
    };
    if (url.pathname === '/api/agents/search' && req.method === 'POST' && options.platformAgents !== false) {
      // PlatformAgentsSearchResponse: a page of results (and the deprecated agents copy), with a cursor.
      const request = JSON.parse(body || '{}') as { name?: unknown; page_size?: unknown; cursor?: unknown };
      state.agentRequests.push({ path: url.pathname, body: request });
      const size = typeof request.page_size === 'number' ? Math.min(request.page_size, pageSize) : pageSize;
      const start = typeof request.cursor === 'string' ? Number(request.cursor.replace(/^after-/, '')) : 0;
      const matches = named(request);
      const page = matches.slice(start, start + size).map(withCapabilities);
      const more = start + size < matches.length;
      return json(res, 200, { results: page, agents: page, has_more: more, next_cursor: more ? `after-${start + size}` : null, request_id: `req-${state.agentRequests.length}` });
    }
    if (url.pathname === '/rest/api/v1/agents/search' && req.method === 'POST') {
      const request = JSON.parse(body || '{}') as { name?: unknown };
      state.agentRequests.push({ path: url.pathname, body: request });
      return json(res, 200, { agents: named(request).map(legacyAgent) });
    }
    if (url.pathname === '/rest/api/v1/uploadchatfiles' && req.method === 'POST') {
      // multipart/form-data with one `files` part per file (UploadChatFilesRequest).
      if (options.uploads === false) return json(res, 403, { message: 'Chat files are turned off' });
      const boundary = /boundary=([^;]+)/.exec(req.headers['content-type'] ?? '')?.[1];
      if (!boundary) return json(res, 400, { message: 'Not multipart' });
      const files = body
        .split(`--${boundary}`)
        .slice(1, -1)
        .map((part) => {
          const cut = part.indexOf('\r\n\r\n');
          const head = part.slice(0, cut);
          return { name: /filename="([^"]*)"/.exec(head)?.[1] ?? '', type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() ?? '', bytes: part.length - cut - 6 };
        });
      state.uploads.push(files);
      const now = Math.floor(Date.now() / 1000);
      return json(res, 200, { files: files.map((f, i) => ({ id: `FILE_${state.uploads.length}_${i + 1}`, name: f.name, metadata: { status: 'PROCESSED', uploadTime: now, mimeType: f.type } })) });
    }
    if (url.pathname === '/rest/api/v1/chat' && req.method === 'POST') {
      const request = JSON.parse(body) as MockChatRequest;
      state.chats.push(request);
      // Held until released, so a picture can catch the chat while it waits for Glean.
      if (state.hold) await state.hold;
      const answer = state.answers.length ? state.answers.shift()! : `You said: ${lastUserText(request)}`;
      if (typeof answer === 'object' && 'status' in answer) {
        res.writeHead(answer.status, { 'content-type': 'application/json', ...CORS, ...(answer.retryAfter ? { 'retry-after': answer.retryAfter } : {}) });
        res.end(answer.body ?? JSON.stringify({ message: 'Mock failure' }));
        return;
      }
      const agentConfig = { agent: request.agentConfig?.agent ?? 'DEFAULT', mode: 'DEFAULT' };
      const message = (messageType: string, fragments: unknown) => ({ messages: [{ author: 'GLEAN_AI', messageType, agentConfig, fragments }], chatId: 'chat-1' });
      if (typeof answer === 'object') {
        return json(res, 200, message('ERROR', [{ text: answer.error }]));
      }
      if (!request.stream) return json(res, 200, message('CONTENT', [{ text: answer }]));
      res.writeHead(200, { 'content-type': 'text/plain', ...CORS });
      const lines = [message('UPDATE', [{ text: 'Reading the conversation' }]), message('CONTENT', null)];
      for (let i = 0; i < answer.length; i += chunk) lines.push(message('CONTENT', [{ text: answer.slice(i, i + chunk) }]));
      lines.push(message('CONTENT', [{ citation: { sourceDocument: { title: 'Glean help', url: 'https://example.com/glean-help' } } }]));
      // Lines split across writes, as a network may deliver them.
      const wire = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
      const cut = Math.floor(wire.length / 2);
      res.write(wire.slice(0, cut));
      res.end(wire.slice(cut));
      return;
    }
    json(res, 404, { message: 'Not found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  state.origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  // Kept-alive connections (a browser keeps them) would hold close() open, so they go too.
  state.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return state;
}
