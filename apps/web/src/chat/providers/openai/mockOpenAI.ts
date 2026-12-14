import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/**
 * A stand-in OpenAI Chat Completions server for tests (unit and end to end), for ChatGPT and for
 * OpenAI-compatible servers, built from OpenAI's API reference: POST /v1/chat/completions (a
 * chat.completion object, or with `stream: true` chat.completion.chunk `data:` events with
 * `delta.content` and `delta.tool_calls` pieces, ending with `data: [DONE]`), GET /v1/models,
 * a Bearer key, and errors as `{"error":{"message","type","code"}}`. With `tools: false` it acts
 * like a server whose model takes no tools (Ollama answers 400 "does not support tools").
 */

export interface MockToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export type MockOpenAIAnswer = string | { text?: string; toolCalls?: MockToolCall[] } | { status: number; message?: string; retryAfter?: string };

export interface MockOpenAIOptions {
  /** Keys accepted as Bearer; none: the server needs no key (a local Ollama). */
  keys?: string[];
  answers?: MockOpenAIAnswer[];
  chunk?: number;
  /** Model ids for GET /v1/models; false answers 404. */
  models?: string[] | false;
  /** False: a request with `tools` is refused with 400. */
  tools?: boolean;
}

export interface MockOpenAI {
  base: string;
  requests: Record<string, unknown>[];
  headers: Record<string, string | string[] | undefined>[];
  answers: MockOpenAIAnswer[];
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

const pieces = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/** Text of the last user message. */
export function lastOpenAIUserText(request: Record<string, unknown>): string {
  const messages = (request.messages ?? []) as { role: string; content: unknown }[];
  const last = [...messages].reverse().find((m) => m.role === 'user');
  if (!last) return '';
  if (typeof last.content === 'string') return last.content;
  return Array.isArray(last.content) ? (last.content as { type: string; text?: string }[]).map((p) => (p.type === 'text' ? (p.text ?? '') : '')).join('') : '';
}

export async function startMockOpenAI(options: MockOpenAIOptions = {}): Promise<MockOpenAI> {
  const keys = options.keys ? new Set(options.keys) : null;
  const chunk = options.chunk ?? 5;
  const models = options.models ?? ['gpt-5', 'gpt-4o', 'text-embedding-3-small', 'whisper-1'];
  const state: MockOpenAI = { base: '', requests: [], headers: [], answers: [...(options.answers ?? [])], close: async () => undefined };
  let callIds = 0;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }
    if (keys) {
      const auth = req.headers.authorization ?? '';
      if (!keys.has(auth.replace(/^Bearer /, ''))) return json(res, 401, { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error', code: 'invalid_api_key' } });
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (models === false) return json(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
      return json(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', created: 1700000000, owned_by: 'system' })) });
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') return json(res, 404, { error: { message: 'Not found', type: 'invalid_request_error' } });
    const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    state.requests.push(body);
    state.headers.push({ ...req.headers });
    if (options.tools === false && Array.isArray(body.tools)) return json(res, 400, { error: { message: `${String(body.model)} does not support tools`, type: 'invalid_request_error' } });
    const answer = state.answers.shift() ?? `You said: ${lastOpenAIUserText(body)}`;
    if (typeof answer === 'object' && 'status' in answer) {
      return json(res, answer.status, { error: { message: answer.message ?? 'Something went wrong.', type: 'server_error' } }, answer.retryAfter ? { 'retry-after': answer.retryAfter } : {});
    }
    const text = typeof answer === 'string' ? answer : (answer.text ?? '');
    const calls = typeof answer === 'object' ? (answer.toolCalls ?? []).map((c) => ({ id: `call_${++callIds}`, ...c })) : [];
    const finish = calls.length ? 'tool_calls' : 'stop';
    const id = `chatcmpl-${state.requests.length}`;
    if (body.stream !== true) {
      const message = { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } : {}) };
      return json(res, 200, { id, object: 'chat.completion', created: 1700000000, model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...CORS });
    const send = (delta: Record<string, unknown>, finishReason: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1700000000, model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`);
    send({ role: 'assistant', content: '' });
    for (const piece of pieces(text, chunk)) send({ content: piece });
    calls.forEach((c, index) => {
      send({ tool_calls: [{ index, id: c.id, type: 'function', function: { name: c.name, arguments: '' } }] });
      for (const piece of pieces(JSON.stringify(c.arguments), chunk)) send({ tool_calls: [{ index, function: { arguments: piece } }] });
    });
    send({}, finish);
    res.write('data: [DONE]\n\n');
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
