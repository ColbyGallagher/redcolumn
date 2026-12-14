import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A stand-in Glean instance for tests (unit and end to end), built from the request and response
 * shapes in Glean's client OpenAPI spec (client_rest.yaml): POST /rest/api/v1/chat with streamed
 * newline-delimited ChatResponse lines, POST /rest/api/v1/agents/search, and the OAuth
 * authorization server (/.well-known/oauth-authorization-server, /oauth/register,
 * /oauth/authorize, /oauth/token). No Glean account was available to record real traffic.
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
  agents?: { agent_id: string; name: string; description?: string }[];
}

export interface MockGlean {
  origin: string;
  /** Every chat request body, in order. */
  chats: MockChatRequest[];
  answers: MockAnswer[];
  /** OAuth: clients registered, and the token the code exchange gives. */
  registered: Record<string, unknown>[];
  tokenRequests: URLSearchParams[];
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
  const state: MockGlean = { origin: '', chats: [], answers: [...(options.answers ?? [])], registered: [], tokenRequests: [], tokens, close: async () => undefined };
  const codes = new Map<string, string>();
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
        scopes_supported: ['chat', 'search', 'agents', 'offline_access'],
      });
    }
    const body = req.method === 'POST' ? await readBody(req) : '';
    if (url.pathname === '/oauth/register') {
      const client = JSON.parse(body) as Record<string, unknown>;
      state.registered.push(client);
      return json(res, 201, { ...client, client_id: `client-${state.registered.length}` });
    }
    if (url.pathname === '/oauth/authorize') {
      // Signs the person straight in: redirects back with a code tied to the PKCE challenge.
      const code = `code-${codes.size + 1}`;
      codes.set(code, url.searchParams.get('code_challenge') ?? '');
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: back.href });
      res.end();
      return;
    }
    if (url.pathname === '/oauth/token') {
      const form = new URLSearchParams(body);
      state.tokenRequests.push(form);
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
    if (url.pathname === '/rest/api/v1/agents/search' && req.method === 'POST') {
      const name = (JSON.parse(body || '{}') as { name?: string }).name ?? '';
      return json(res, 200, { agents: agents.filter((a) => a.name.toLowerCase().includes(name.toLowerCase())).map((a) => ({ ...a, capabilities: { 'ap.io.messages': true, 'ap.io.streaming': true } })) });
    }
    if (url.pathname === '/rest/api/v1/chat' && req.method === 'POST') {
      const request = JSON.parse(body) as MockChatRequest;
      state.chats.push(request);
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
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}
