import assert from 'node:assert/strict';
import test from 'node:test';
import { browserTransport } from './browserTransport';
import { foldResponse, GLEAN_AGENT_TYPES, gleanChatRequest, GleanProvider, takeLines, type GleanTransport } from './glean';
import { startMockGlean } from './mockGlean';
import { ChatAuthError, ChatBusyError } from '../chat/provider';
import { gleanConnector } from './connector';

const labels = { agentType: (type: string) => ({ label: `L-${type}`, description: `D-${type}` }) };

test('the conversation goes to Glean most recent first, with the picked agent type', () => {
  const request = gleanChatRequest(
    [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'reply' },
      { role: 'user', text: 'second' },
    ],
    'FAST',
  );
  assert.deepEqual(request.messages, [
    { author: 'USER', messageType: 'CONTENT', fragments: [{ text: 'second' }] },
    { author: 'GLEAN_AI', messageType: 'CONTENT', fragments: [{ text: 'reply' }] },
    { author: 'USER', messageType: 'CONTENT', fragments: [{ text: 'first' }] },
  ]);
  assert.deepEqual(request.agentConfig, { agent: 'FAST' });
  assert.equal(request.stream, true);
  assert.equal(request.agentId, undefined);
});

test('a custom agent is sent as agentId, and an unknown agent type falls back to AUTO', () => {
  const agent = gleanChatRequest([{ role: 'user', text: 'hi' }], 'agent:abc');
  assert.equal(agent.agentId, 'abc');
  assert.equal(agent.agentConfig, undefined);
  assert.deepEqual(gleanChatRequest([{ role: 'user', text: 'hi' }], 'NOPE').agentConfig, { agent: 'AUTO' });
});

test('takeLines keeps a line split across chunks until it ends', () => {
  const state = { buf: '' };
  assert.deepEqual(takeLines(state, '{"a":1}\n{"b"'), ['{"a":1}']);
  assert.deepEqual(takeLines(state, ':2}\r\n\n'), ['{"b":2}']);
  assert.equal(state.buf, '');
});

test('a streamed reply arrives as deltas, with the status and citations', async () => {
  const glean = await startMockGlean({ answers: ['There are no holidays!'], chunk: 5 });
  try {
    const provider = new GleanProvider(browserTransport(glean.origin, 'test-token'), labels);
    const deltas: string[] = [];
    const statuses: string[] = [];
    const reply = await provider.send([{ role: 'user', text: 'What are the company holidays?' }], 'ADVANCED', { onText: (d) => deltas.push(d), onStatus: (s) => statuses.push(s) });
    assert.equal(reply.text, 'There are no holidays!');
    // 22 characters in fragments of 5: 5 deltas, joined back into the answer.
    assert.equal(deltas.length, Math.ceil('There are no holidays!'.length / 5));
    assert.equal(deltas.join(''), reply.text);
    assert.deepEqual(statuses, ['Reading the conversation']);
    assert.deepEqual(reply.sources, [{ title: 'Glean help', url: 'https://example.com/glean-help' }]);
    assert.equal(glean.chats.length, 1);
    assert.deepEqual(glean.chats[0]!.agentConfig, { agent: 'ADVANCED' });
    assert.equal(glean.chats[0]!.stream, true);
  } finally {
    await glean.close();
  }
});

test('a reply that is not streamed (one JSON object) is read too', async () => {
  const transport: GleanTransport = async (_path, _body, onChunk) => {
    onChunk(JSON.stringify({ messages: [{ author: 'GLEAN_AI', messageType: 'CONTENT', fragments: [{ text: 'Whole answer' }] }] }, null, 2));
    return { status: 200, retryAfter: null };
  };
  const reply = await new GleanProvider(transport, labels).send([{ role: 'user', text: 'q' }], 'AUTO', {});
  assert.equal(reply.text, 'Whole answer');
});

test('a bad token is a sign-in error, and 429 says how long to wait', async () => {
  const glean = await startMockGlean({ answers: [{ status: 429, retryAfter: '7' }] });
  try {
    const wrong = new GleanProvider(browserTransport(glean.origin, 'wrong'), labels);
    await assert.rejects(wrong.send([{ role: 'user', text: 'hi' }], 'AUTO', {}), ChatAuthError);
    const right = new GleanProvider(browserTransport(glean.origin, 'test-token'), labels);
    await assert.rejects(right.send([{ role: 'user', text: 'hi' }], 'AUTO', {}), (err: unknown) => err instanceof ChatBusyError && err.retryAfterSeconds === 7);
  } finally {
    await glean.close();
  }
});

test('an ERROR message from Glean fails the reply with its text', async () => {
  const glean = await startMockGlean({ answers: [{ error: 'Chat is turned off for you.' }] });
  try {
    const provider = new GleanProvider(browserTransport(glean.origin, 'test-token'), labels);
    await assert.rejects(provider.send([{ role: 'user', text: 'hi' }], 'AUTO', {}), /Chat is turned off for you\./);
  } finally {
    await glean.close();
  }
});

test('models are the agent types, then the custom agents Glean lists', async () => {
  const glean = await startMockGlean({ agents: [{ agent_id: 'a1', name: 'Specs Agent', description: 'Reads specs' }] });
  try {
    const models = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels).models();
    assert.deepEqual(
      models.map((m) => m.id),
      [...GLEAN_AGENT_TYPES, 'agent:a1'],
    );
    assert.deepEqual(models.at(-1), { id: 'agent:a1', label: 'Specs Agent', description: 'Reads specs', group: 'agents' });
    assert.deepEqual(models[0], { id: 'AUTO', label: 'L-AUTO', description: 'D-AUTO', group: 'modes' });
  } finally {
    await glean.close();
  }
});

test('agents: the Most Agents Listed preference stops the reading (3 of 5 in pages of 2)', async () => {
  const glean = await startMockGlean({
    agentPageSize: 2,
    agents: [1, 2, 3, 4, 5].map((n) => ({ agent_id: `p${n}`, name: `Agent ${n}`, trigger: { type: 'CHAT_MESSAGE' } })),
  });
  try {
    const all = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels).models();
    assert.equal(all.filter((m) => m.group === 'agents').length, 5, 'the default lists all five');
    const before = glean.agentRequests.length;
    const three = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels, { maxAgents: () => 3 }).models();
    // Pages of two: the first request gives 2, the second asks for the 1 still wanted; no third request.
    assert.equal(glean.agentRequests.length - before, 2);
    assert.deepEqual(three.filter((m) => m.group === 'agents').map((m) => m.id), ['agent:p1', 'agent:p2', 'agent:p3']);
  } finally {
    await glean.close();
  }
});

test('agents come from the Platform API a page at a time, chat agents only', async () => {
  const glean = await startMockGlean({
    agentPageSize: 2,
    agents: [
      { agent_id: 'p1', name: 'One', trigger: { type: 'CHAT_MESSAGE' } },
      { agent_id: 'p2', name: 'Form', trigger: { type: 'INPUT_FORM' } },
      { agent_id: 'p3', name: 'Three' },
      { agent_id: 'p4', name: 'Draft', is_draft: true, trigger: { type: 'CHAT_MESSAGE' } },
      { agent_id: 'p5', name: 'Five', trigger: { type: 'CHAT_MESSAGE' } },
    ],
  });
  try {
    const models = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels).models();
    // Five agents in pages of two: three requests, the second and third with the cursor they were given.
    assert.deepEqual(
      glean.agentRequests.map((r) => [r.path, r.body.cursor ?? null]),
      [
        ['/api/agents/search', null],
        ['/api/agents/search', 'after-2'],
        ['/api/agents/search', 'after-4'],
      ],
    );
    // The input-form agent and the draft cannot be chatted with; an agent with no trigger is kept.
    assert.deepEqual(
      models.filter((m) => m.group === 'agents').map((m) => m.id),
      ['agent:p1', 'agent:p3', 'agent:p5'],
    );
  } finally {
    await glean.close();
  }
});

test('an instance without the Platform API falls back to the older agent list', async () => {
  const glean = await startMockGlean({ platformAgents: false, agents: [{ agent_id: 'old1', name: 'Old Agent' }] });
  try {
    const models = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels).models();
    assert.deepEqual(
      glean.agentRequests.map((r) => r.path),
      ['/rest/api/v1/agents/search'],
    );
    assert.deepEqual(
      models.map((m) => m.id),
      [...GLEAN_AGENT_TYPES, 'agent:old1'],
    );
  } finally {
    await glean.close();
  }
});

test('the older agent list leaves out agents that do not take messages', async () => {
  // The Client API's Agent has no trigger; a form agent says so with capabilities['ap.io.messages'] false.
  const glean = await startMockGlean({
    platformAgents: false,
    agents: [
      { agent_id: 'old1', name: 'Chat Agent', trigger: { type: 'CHAT_MESSAGE' } },
      { agent_id: 'old2', name: 'Form Agent', trigger: { type: 'INPUT_FORM' } },
    ],
  });
  try {
    const models = await new GleanProvider(browserTransport(glean.origin, 'test-token'), labels).models();
    assert.deepEqual(
      models.filter((m) => m.group === 'agents').map((m) => m.id),
      ['agent:old1'],
    );
  } finally {
    await glean.close();
  }
});

test('a token Glean rejects on the agent list is a sign-in error', async () => {
  const glean = await startMockGlean();
  try {
    await assert.rejects(new GleanProvider(browserTransport(glean.origin, 'wrong'), labels).models(), ChatAuthError);
  } finally {
    await glean.close();
  }
});

test('the browser sign-in checks a token on the older list when the new one is missing', async () => {
  const glean = await startMockGlean({ platformAgents: false });
  try {
    const connector = gleanConnector({ desktop: null });
    await assert.rejects(connector.signIn('token', { instance: glean.origin, token: 'wrong' }), /did not accept/);
    assert.deepEqual(await connector.signIn('token', { instance: glean.origin, token: 'test-token' }), { provider: 'glean', address: glean.origin, method: 'token' });
    assert.deepEqual(await connector.account(), { provider: 'glean', address: glean.origin, method: 'token' });
    assert.deepEqual(
      glean.agentRequests.map((r) => r.path),
      ['/rest/api/v1/agents/search'],
    );
  } finally {
    await glean.close();
  }
});

test('without the agents scope the agent types are still offered', async () => {
  const transport: GleanTransport = async () => ({ status: 403, retryAfter: null });
  const models = await new GleanProvider(transport, labels).models();
  assert.deepEqual(
    models.map((m) => m.id),
    [...GLEAN_AGENT_TYPES],
  );
});

test('cited sources keep web addresses only: a javascript: or file: link is dropped', () => {
  const reply = { text: '', sources: [] };
  const cite = (url: string) => ({ text: '', citation: { sourceDocument: { title: 'Doc', url } } });
  const fragments = [cite('javascript:alert(1)'), cite('file:///etc/passwd'), cite(' https://example.com/a '), cite('mailto:help@example.com')];
  foldResponse(reply, { messages: [{ author: 'GLEAN_AI', messageType: 'CONTENT', fragments }] }, {});
  assert.deepEqual(reply.sources, [
    { title: 'Doc', url: 'https://example.com/a' },
    { title: 'Doc', url: 'mailto:help@example.com' },
  ]);
});
