import assert from 'node:assert/strict';
import test from 'node:test';
import { runChatTurn, type ChatEntry, type ToolHost, type ToolSpec } from '../chat/toolLoop';
import { browserTransport } from './browserTransport';
import { GleanProvider } from './glean';
import { lastUserText, startMockGlean } from './mockGlean';

// The prompt-and-parse tool loop (chat/textToolLoop.ts) against a stand-in Glean server.

const TOOLS: ToolSpec[] = [
  {
    name: 'list_markups',
    description: 'Lists markups.',
    inputSchema: { type: 'object', properties: { document: { type: 'string' }, page: { type: 'integer', minimum: 1 } } },
  },
  {
    name: 'delete_markups',
    description: 'Deletes markups.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'], additionalProperties: false },
  },
];

const block = (value: unknown) => '```redcolumn-tool\n' + JSON.stringify(value) + '\n```';
const labels = { agentType: (type: string) => ({ label: type, description: '' }) };

function fakeHost(log: { name: string; args: Record<string, unknown> }[], fail?: string): ToolHost {
  return {
    tools: async () => TOOLS,
    run: async (name, args) => {
      log.push({ name, args });
      if (name === fail) return { ok: false, text: 'The person did not allow this.' };
      return { ok: true, text: JSON.stringify({ markups: [{ id: 'm1', type: 'cloud' }] }) };
    },
  };
}

test('the loop runs a tool Glean asks for and sends the result back (mock Glean server)', async () => {
  const glean = await startMockGlean({ answers: [`Checking.\n${block({ name: 'list_markups', arguments: { page: 1 } })}`, 'There is one cloud on page 1.'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    const turns = await runChatTurn({
      provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels),
      modelId: 'AUTO',
      host: fakeHost(log),
      turns: [],
      userText: 'What is on page 1?',
      events: { onEntry: (e) => entries.push(e) },
    });
    assert.deepEqual(log, [{ name: 'list_markups', args: { page: 1 } }]);
    assert.equal(glean.chats.length, 2);
    // First request: the instructions, then the question, in the only message.
    assert.match(lastUserText(glean.chats[0]!), /### list_markups[\s\S]*What is on page 1\?$/);
    // Second request: the tool result is the most recent message, the question the oldest.
    const second = glean.chats[1]!.messages;
    assert.equal(second.length, 3);
    assert.match(second[0]!.fragments[0]!.text!, /^```redcolumn-result\n\{"name":"list_markups","ok":true\}\n\{"markups":\[\{"id":"m1","type":"cloud"\}\]\}\n```$/);
    assert.equal(second[1]!.author, 'GLEAN_AI');
    assert.match(second[2]!.fragments[0]!.text!, /What is on page 1\?$/);
    assert.deepEqual(
      entries.map((e) => e.kind),
      ['user', 'assistant', 'tool', 'assistant'],
    );
    assert.deepEqual(entries[3], { kind: 'assistant', text: 'There is one cloud on page 1.', sources: [{ title: 'Glean help', url: 'https://example.com/glean-help' }] });
    // What to send next time: question, reply with the call, result, final reply.
    assert.deepEqual(
      turns.map((t) => t.role),
      ['user', 'assistant', 'user', 'assistant'],
    );
  } finally {
    await glean.close();
  }
});

test('a malformed call gets one re-ask, and the corrected call runs', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'delete_markups', arguments: {} }), block({ name: 'delete_markups', arguments: { ids: ['m1'] } }), 'Deleted.'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'Delete m1' });
    assert.deepEqual(log, [{ name: 'delete_markups', args: { ids: ['m1'] } }]);
    assert.match(lastUserText(glean.chats[1]!), /could not be used:\n- delete_markups: arguments\.ids is required\./);
  } finally {
    await glean.close();
  }
});

test('two malformed replies in a row stop the loop without running anything', async () => {
  const bad = block({ name: 'delete_markups', arguments: {} });
  const glean = await startMockGlean({ answers: [bad, bad, 'never sent'] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'Delete', events: { onEntry: (e) => entries.push(e) } });
    assert.equal(glean.chats.length, 2);
    assert.deepEqual(log, []);
    assert.equal(entries.at(-1)?.kind, 'notice');
  } finally {
    await glean.close();
  }
});

test('the loop stops at the step limit', async () => {
  const call = block({ name: 'list_markups', arguments: {} });
  const glean = await startMockGlean({ answers: [call, call, call, call] });
  try {
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const entries: ChatEntry[] = [];
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost(log), turns: [], userText: 'loop', maxSteps: 2, events: { onEntry: (e) => entries.push(e) } });
    // Two rounds of tools run; the third reply still asks for one and the loop stops instead.
    assert.equal(log.length, 2);
    assert.equal(glean.chats.length, 3);
    assert.deepEqual(entries.at(-1), { kind: 'notice', code: 'stepLimit', detail: '2' });
  } finally {
    await glean.close();
  }
});

test('a denied tool goes back to Glean as a failed result', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'delete_markups', arguments: { ids: ['m1'] } }), 'Understood.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: fakeHost([], 'delete_markups'), turns: [], userText: 'Delete m1' });
    assert.match(lastUserText(glean.chats[1]!), /\{"name":"delete_markups","ok":false\}\nThe person did not allow this\./);
  } finally {
    await glean.close();
  }
});

const pictureHost: ToolHost = {
  tools: async () => TOOLS,
  run: async () => ({ ok: true, text: '{"page":1}\n[A picture was returned here.]', images: [{ mimeType: 'image/png', data: Buffer.from('PNGBYTES').toString('base64') }] }),
};

test('a picture a tool returns is uploaded to Glean and named by the results message', async () => {
  const glean = await startMockGlean({ answers: [block({ name: 'list_markups', arguments: {} }), 'I see it.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: pictureHost, turns: [], userText: 'Look' });
    assert.equal(glean.uploads.length, 1);
    assert.deepEqual(
      glean.uploads[0]!.map((f) => [f.name, f.type, f.bytes]),
      [['list_markups-1-1.png', 'image/png', 'PNGBYTES'.length]],
    );
    // Most recent message first: the results message carries the uploaded file's id.
    const results = glean.chats[1]!.messages[0] as { uploadedFileIds?: string[]; fragments: { text?: string }[] };
    assert.deepEqual(results.uploadedFileIds, ['FILE_1_1']);
    assert.match(results.fragments[0]!.text!, /\[The picture is attached to this message\.\]$/);
  } finally {
    await glean.close();
  }
});

test('when Glean takes no pictures, the AI is told to use the text', async () => {
  const glean = await startMockGlean({ uploads: false, answers: [block({ name: 'list_markups', arguments: {} }), 'OK.'] });
  try {
    await runChatTurn({ provider: new GleanProvider(browserTransport(glean.origin, 'test-token'), labels), modelId: 'AUTO', host: pictureHost, turns: [], userText: 'Look' });
    const results = glean.chats[1]!.messages[0] as { uploadedFileIds?: string[]; fragments: { text?: string }[] };
    assert.equal(results.uploadedFileIds, undefined);
    assert.match(results.fragments[0]!.text!, /could not be passed on \(Glean answered 403: Chat files are turned off\)\. Use the text in the results\.\]$/);
  } finally {
    await glean.close();
  }
});
