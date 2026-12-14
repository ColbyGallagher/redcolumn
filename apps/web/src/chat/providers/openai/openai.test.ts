import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatAuthError, ChatBusyError } from '../../provider';
import { runChatTurn, type ChatEntry, type ToolHost, type ToolSpec } from '../../toolLoop';
import { browserKeyTransport } from '../keyConnector';
import { openaiConnector } from './connector';
import { startMockOpenAI } from './mockOpenAI';
import { isOpenAIChatModel, openaiMessages, OpenAIProvider } from './openai';

const KEY = 'sk-test-openai-key';
const TOOLS: ToolSpec[] = [{ name: 'list_markups', description: 'Lists markups.', inputSchema: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } } } }];

const provider = (base: string, options: ConstructorParameters<typeof OpenAIProvider>[1] = {}, key = KEY) => new OpenAIProvider(browserKeyTransport('openai', base, key), { filterModels: true, ...options });

test('tool calls go as tool_calls, results as role "tool" messages, pictures after them in a user message', () => {
  const messages = openaiMessages(
    [
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: '', toolCalls: [{ id: 'call_1', name: 'list_markups', arguments: { page: 1 } }] },
      { role: 'user', text: '', toolResults: [{ callId: 'call_1', name: 'list_markups', ok: true, text: '[]', images: [{ mimeType: 'image/png', data: 'AAA=' }] }] },
    ],
    'Be brief.',
    true,
  );
  assert.deepEqual(messages, [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_markups', arguments: '{"page":1}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: '[]' },
    { role: 'user', content: [{ type: 'text', text: 'The pictures the tools above returned.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA=' } }] },
  ]);
  // A service that takes no pictures gets none.
  assert.equal(openaiMessages([{ role: 'user', text: '', toolResults: [{ callId: 'c', name: 'x', ok: true, text: 't', images: [{ mimeType: 'image/png', data: 'AAA=' }] }] }], undefined, false).length, 1);
});

test('a streamed reply arrives as deltas; one not streamed reads the same', async () => {
  const openai = await startMockOpenAI({ keys: [KEY], answers: ['Streaming works fine.', 'Whole reply.'] });
  try {
    const deltas: string[] = [];
    const streamed = await provider(openai.base).send([{ role: 'user', text: 'Hi' }], 'gpt-5', { onText: (d) => deltas.push(d) });
    assert.equal(streamed.text, 'Streaming works fine.');
    assert.equal(deltas.join(''), 'Streaming works fine.');
    assert.equal(deltas.length, Math.ceil('Streaming works fine.'.length / 5));
    assert.equal(openai.headers[0]!.authorization, `Bearer ${KEY}`);
    const whole = await provider(openai.base, { stream: false }).send([{ role: 'user', text: 'Hi' }], 'gpt-5', {});
    assert.equal(whole.text, 'Whole reply.');
    assert.equal(openai.requests[1]!.stream, false);
  } finally {
    await openai.close();
  }
});

test('a tool call round trip, streamed and not: arguments arrive in pieces, the result goes back with its id', async () => {
  for (const stream of [true, false]) {
    const openai = await startMockOpenAI({ keys: [KEY], answers: [{ toolCalls: [{ name: 'list_markups', arguments: { page: 3 } }] }, 'Nothing on page 3.'] });
    try {
      const log: { name: string; args: Record<string, unknown> }[] = [];
      const entries: ChatEntry[] = [];
      const host: ToolHost = {
        tools: async () => TOOLS,
        run: async (name, args) => {
          log.push({ name, args });
          return { ok: true, text: '{"markups":[]}', images: [{ mimeType: 'image/png', data: 'UE5H' }] };
        },
      };
      await runChatTurn({ provider: provider(openai.base, { stream }), modelId: 'gpt-5', host, turns: [], userText: 'Page 3?', events: { onEntry: (e) => entries.push(e) } });
      assert.deepEqual(log, [{ name: 'list_markups', args: { page: 3 } }]);
      const first = openai.requests[0]!;
      assert.deepEqual(first.tools, [{ type: 'function', function: { name: 'list_markups', description: 'Lists markups.', parameters: TOOLS[0]!.inputSchema } }]);
      assert.equal((first.messages as { role: string }[])[0]!.role, 'system');
      const second = openai.requests[1]!.messages as Record<string, unknown>[];
      assert.deepEqual(second.slice(2), [
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'list_markups', arguments: '{"page":3}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '{"markups":[]}' },
        { role: 'user', content: [{ type: 'text', text: 'The pictures the tools above returned.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,UE5H' } }] },
      ]);
      assert.deepEqual(
        entries.map((e) => e.kind),
        ['user', 'tool', 'assistant'],
      );
    } finally {
      await openai.close();
    }
  }
});

test('errors: a wrong key asks to sign in, 429 is busy, others say what the server said', async () => {
  const openai = await startMockOpenAI({ keys: [KEY], answers: [{ status: 429, message: 'Rate limit reached', retryAfter: '3' }, { status: 500, message: 'The server had an error' }] });
  try {
    await assert.rejects(provider(openai.base, {}, 'sk-wrong-key-value').send([{ role: 'user', text: 'Hi' }], 'gpt-5', {}), ChatAuthError);
    await assert.rejects(provider(openai.base).send([{ role: 'user', text: 'Hi' }], 'gpt-5', {}), (err: unknown) => err instanceof ChatBusyError && err.retryAfterSeconds === 3);
    await assert.rejects(provider(openai.base).send([{ role: 'user', text: 'Hi' }], 'gpt-5', {}), /OpenAI answered 500: The server had an error/);
  } finally {
    await openai.close();
  }
});

test('the model menu has OpenAI chat models only', async () => {
  assert.ok(isOpenAIChatModel('gpt-5') && isOpenAIChatModel('o3') && isOpenAIChatModel('chatgpt-4o-latest'));
  assert.ok(!isOpenAIChatModel('whisper-1') && !isOpenAIChatModel('text-embedding-3-small') && !isOpenAIChatModel('gpt-4o-realtime-preview'));
  const openai = await startMockOpenAI({ keys: [KEY] });
  try {
    assert.deepEqual(
      (await provider(openai.base).models()).map((m) => m.id),
      ['gpt-4o', 'gpt-5'],
    );
  } finally {
    await openai.close();
  }
});

test('the browser sign-in refuses a wrong key and keeps a good one for the tab', async () => {
  const openai = await startMockOpenAI({ keys: [KEY] });
  try {
    const connector = openaiConnector({ desktop: null });
    await assert.rejects(connector.signIn('key', { key: 'sk-wrong-key-value', address: openai.base }), /ChatGPT did not accept that key/);
    assert.deepEqual(await connector.signIn('key', { key: KEY, address: openai.base }), { provider: 'openai', address: openai.base, method: 'key' });
    await assert.rejects(connector.signIn('key', { key: '', address: openai.base }), /Paste your API key/);
  } finally {
    await openai.close();
  }
});
