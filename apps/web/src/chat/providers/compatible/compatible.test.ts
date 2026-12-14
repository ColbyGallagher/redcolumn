import assert from 'node:assert/strict';
import test from 'node:test';
import { runChatTurn, type ChatEntry, type ToolHost, type ToolSpec } from '../../toolLoop';
import { browserKeyTransport } from '../keyConnector';
import { lastOpenAIUserText, startMockOpenAI } from '../openai/mockOpenAI';
import { OpenAIProvider } from '../openai/openai';
import { compatibleConnector } from './connector';

const TOOLS: ToolSpec[] = [{ name: 'list_markups', description: 'Lists markups.', inputSchema: { type: 'object', properties: { page: { type: 'integer', minimum: 1 } } } }];
const block = (value: unknown) => '```redcolumn-tool\n' + JSON.stringify(value) + '\n```';

const compatible = (base: string, model?: string) => new OpenAIProvider(browserKeyTransport('compatible', base, ''), { id: 'compatible', name: base, images: false, fallbackToText: true, ...(model ? { extraModel: model } : {}) });

function host(log: string[]): ToolHost {
  return {
    tools: async () => TOOLS,
    run: async (name) => {
      log.push(name);
      return { ok: true, text: '{"markups":[]}', images: [{ mimeType: 'image/png', data: 'UE5H' }] };
    },
  };
}

test('a server with tools gets them as tool definitions, no key, and no pictures', async () => {
  const server = await startMockOpenAI({ answers: [{ toolCalls: [{ name: 'list_markups', arguments: {} }] }, 'Done.'] });
  try {
    const log: string[] = [];
    await runChatTurn({ provider: compatible(server.base), modelId: 'hermes', host: host(log), turns: [], userText: 'List' });
    assert.deepEqual(log, ['list_markups']);
    assert.equal(server.headers[0]!.authorization, undefined);
    assert.ok(Array.isArray(server.requests[0]!.tools));
    const second = server.requests[1]!.messages as { role: string; content: string }[];
    assert.equal(second.at(-1)!.role, 'tool');
    assert.match(second.at(-1)!.content, /\[A picture could not be passed on: this chat service takes no pictures\. Use the text\.\]$/);
  } finally {
    await server.close();
  }
});

test('a server that refuses tools gets the same message again with the text tool loop, and keeps it', async () => {
  const server = await startMockOpenAI({ tools: false, answers: [`Let me look.\n${block({ name: 'list_markups', arguments: { page: 1 } })}`, 'Nothing there.', 'Hello.'] });
  try {
    const log: string[] = [];
    const entries: ChatEntry[] = [];
    const provider = compatible(server.base);
    const turns = await runChatTurn({ provider, modelId: 'hermes', host: host(log), turns: [], userText: 'What is on page 1?', events: { onEntry: (e) => entries.push(e) } });
    assert.equal(provider.toolMode, 'text');
    assert.deepEqual(log, ['list_markups']);
    // First: refused with tools. Then: the tools described in the message, and the result as a block.
    assert.equal(server.requests.length, 3);
    assert.ok(Array.isArray(server.requests[0]!.tools));
    assert.equal(server.requests[1]!.tools, undefined);
    assert.match(lastOpenAIUserText(server.requests[1]!), /### list_markups[\s\S]*What is on page 1\?$/);
    assert.match(lastOpenAIUserText(server.requests[2]!), /^```redcolumn-result\n\{"name":"list_markups","ok":true\}/);
    // The person's message shows once.
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['user', 'assistant', 'tool', 'assistant'],
    );
    // The next message goes straight to the text loop.
    await runChatTurn({ provider, modelId: 'hermes', host: host(log), turns, userText: 'Hi' });
    assert.equal(server.requests.length, 4);
    assert.equal(server.requests[3]!.tools, undefined);
  } finally {
    await server.close();
  }
});

test('when the request fails without tools too, tools were not the problem: the error shows and tools stay on', async () => {
  const server = await startMockOpenAI({ answers: [{ status: 400, message: 'model "nope" not found' }, { status: 400, message: 'model "nope" not found' }] });
  try {
    const provider = compatible(server.base);
    await assert.rejects(runChatTurn({ provider, modelId: 'nope', host: host([]), turns: [], userText: 'Hi' }), /answered 400: model "nope" not found/);
    assert.equal(provider.toolMode, 'native');
  } finally {
    await server.close();
  }
});

test('a server without a model list still offers the model typed at sign-in; sign-in needs no key', async () => {
  const server = await startMockOpenAI({ models: false });
  try {
    assert.deepEqual(
      (await compatible(server.base, 'hermes-4').models()).map((m) => m.id),
      ['hermes-4'],
    );
    const connector = compatibleConnector({ desktop: null });
    await assert.rejects(connector.signIn('key', { address: '', model: 'hermes-4' }), /Type the server’s address/);
    const account = await connector.signIn('key', { address: server.base, model: 'hermes-4', key: '' });
    assert.deepEqual(account, { provider: 'compatible', address: server.base, method: 'key', model: 'hermes-4' });
    assert.equal(connector.defaultModel(account), 'hermes-4');
  } finally {
    await server.close();
  }
});
