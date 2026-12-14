import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A stand-in Anthropic API for tests (unit and end to end), built from the request and response
 * shapes in Anthropic's API reference: POST /v1/messages (a Message object, or with `stream: true`
 * the events message_start, content_block_start, content_block_delta (text_delta,
 * input_json_delta), content_block_stop, message_delta, message_stop, and `error`), GET
 * /v1/models, `x-api-key` and `anthropic-version` headers, and errors as
 * `{"type":"error","error":{"type","message"}}`. Answers are scripted by each test.
 */

export interface MockToolUse {
  name: string;
  input: Record<string, unknown>;
}

/** A scripted answer: reply text, text with tool calls, or a status to fail with. */
export type MockClaudeAnswer = string | { text?: string; toolUse?: MockToolUse[] } | { status: number; type?: string; message?: string; retryAfter?: string } | { streamError: string };

export interface MockClaudeOptions {
  keys?: string[];
  answers?: MockClaudeAnswer[];
  /** Characters per streamed text or JSON piece. */
  chunk?: number;
  /** Models for GET /v1/models; false answers 404. */
  models?: { id: string; display_name: string }[] | false;
}

export interface MockClaude {
  /** Where the API is, with /v1 (what the sign-in's address field takes). */
  base: string;
  /** Every POST /v1/messages body, in order. */
  requests: Record<string, unknown>[];
  /** The headers of each of those requests. */
  headers: Record<string, string | string[] | undefined>[];
  answers: MockClaudeAnswer[];
  close(): Promise<void>;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access, content-type, accept',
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

const pieces = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/** Text of the last user message's text blocks. */
export function lastClaudeUserText(request: Record<string, unknown>): string {
  const messages = (request.messages ?? []) as { role: string; content: string | { type: string; text?: string }[] }[];
  const last = [...messages].reverse().find((m) => m.role === 'user');
  if (!last) return '';
  return typeof last.content === 'string' ? last.content : last.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
}

export async function startMockClaude(options: MockClaudeOptions = {}): Promise<MockClaude> {
  const keys = new Set(options.keys ?? ['sk-ant-test-key']);
  const chunk = options.chunk ?? 5;
  const models = options.models ?? [
    { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' },
    { id: 'claude-test-1', display_name: 'Claude Test 1' },
  ];
  const state: MockClaude = { base: '', requests: [], headers: [], answers: [...(options.answers ?? [])], close: async () => undefined };
  let toolIds = 0;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !keys.has(key)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
    if (!req.headers['anthropic-version']) return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'anthropic-version: header is required' } });
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (models === false) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
      return json(res, 200, { data: models.map((m) => ({ type: 'model', created_at: '2026-01-01T00:00:00Z', ...m })), has_more: false, first_id: models[0]?.id ?? null, last_id: models.at(-1)?.id ?? null });
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/messages') return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not found' } });
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    state.requests.push(body);
    state.headers.push({ ...req.headers });
    if (typeof body.model !== 'string' || typeof body.max_tokens !== 'number' || !Array.isArray(body.messages)) return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'model, max_tokens and messages are required' } });
    const answer = state.answers.shift() ?? `You said: ${lastClaudeUserText(body)}`;
    if (typeof answer === 'object' && 'status' in answer) {
      return json(res, answer.status, { type: 'error', error: { type: answer.type ?? 'api_error', message: answer.message ?? 'Something went wrong.' } }, answer.retryAfter ? { 'retry-after': answer.retryAfter } : {});
    }
    const text = typeof answer === 'string' ? answer : 'text' in answer ? (answer.text ?? '') : '';
    const uses = typeof answer === 'object' && 'toolUse' in answer ? (answer.toolUse ?? []).map((u) => ({ id: `toolu_${++toolIds}`, ...u })) : [];
    const stop = uses.length ? 'tool_use' : 'end_turn';
    const id = `msg_${state.requests.length}`;
    if (body.stream !== true) {
      const content = [...(text ? [{ type: 'text', text }] : []), ...uses.map((u) => ({ type: 'tool_use', id: u.id, name: u.name, input: u.input }))];
      return json(res, 200, { id, type: 'message', role: 'assistant', model: body.model, content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS });
    const send = (event: string, data: Record<string, unknown>) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send('message_start', { message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    let index = 0;
    if (text) {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('ping', {});
      for (const piece of pieces(text, chunk)) send('content_block_delta', { index, delta: { type: 'text_delta', text: piece } });
      send('content_block_stop', { index });
      index++;
    }
    if (typeof answer === 'object' && 'streamError' in answer) {
      send('error', { error: { type: 'overloaded_error', message: answer.streamError } });
      res.end();
      return;
    }
    for (const use of uses) {
      send('content_block_start', { index, content_block: { type: 'tool_use', id: use.id, name: use.name, input: {} } });
      for (const piece of pieces(JSON.stringify(use.input), chunk)) send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: piece } });
      send('content_block_stop', { index });
      index++;
    }
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  state.base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
