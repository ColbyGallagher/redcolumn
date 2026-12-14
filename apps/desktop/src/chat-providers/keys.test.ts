import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startMockClaude } from '../../../web/src/chat/providers/claude/mockClaude.ts';
import { startMockOpenAI } from '../../../web/src/chat/providers/openai/mockOpenAI.ts';
import { chatBase, chatRequest } from './hosts.ts';
import { KeyBroker } from './keys.ts';

const KEY = 'sk-ant-test-key';
// A stand-in for safeStorage: reversible, and not the plain text.
const encrypt = (text: string) => Buffer.from(text, 'utf8').reverse();
const decrypt = (data: Buffer) => Buffer.from(data).reverse().toString('utf8');

async function tempFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-keys-'));
  return { file: path.join(dir, 'chat-keys.json'), done: () => fs.rm(dir, { recursive: true, force: true }) };
}

test('chatBase takes https anywhere and plain http only on this computer', () => {
  assert.equal(chatBase('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api/v1');
  assert.equal(chatBase('openrouter.ai/api/v1'), 'https://openrouter.ai/api/v1');
  assert.equal(chatBase('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(chatBase('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1');
  assert.equal(chatBase('http://example.com/v1'), null);
  assert.equal(chatBase('https://user:pass@example.com/v1'), null);
  assert.equal(chatBase('https://example.com/v1?x=1'), null);
  assert.equal(chatBase('file:///etc/passwd'), null);
});

test('chatRequest allows only the table’s calls, with the key in the service’s header', () => {
  const claude = chatRequest('claude', 'https://api.anthropic.com/v1', KEY, 'chat', { model: 'm' }, false)!;
  assert.equal(claude.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(claude.headers['x-api-key'], KEY);
  assert.equal(claude.headers['anthropic-dangerous-direct-browser-access'], undefined);
  assert.equal(chatRequest('claude', 'https://api.anthropic.com/v1', KEY, 'models', null, true)!.headers['anthropic-dangerous-direct-browser-access'], 'true');
  const openai = chatRequest('openai', 'https://api.openai.com/v1', 'sk-x', 'models', null, false)!;
  assert.deepEqual([openai.method, openai.url, openai.headers.authorization], ['GET', 'https://api.openai.com/v1/models', 'Bearer sk-x']);
  assert.equal(chatRequest('openai', 'https://api.openai.com/v1', 'sk-x', 'files', {}, false), null);
  assert.equal(chatRequest('openai', 'https://api.openai.com/v1', 'sk-x', '../admin', {}, false), null);
  assert.equal(chatRequest('openai', 'https://api.openai.com/v1', 'sk-x', 'chat', 'not an object', false), null);
  assert.equal(chatRequest('compatible', 'http://localhost:11434/v1', '', 'models', null, false)!.headers.authorization, undefined);
});

test('a key is checked, saved encrypted (never in plain text), used for calls, and forgotten on sign-out', async () => {
  const claude = await startMockClaude({ keys: [KEY], answers: ['Hello.'] });
  const { file, done } = await tempFile();
  try {
    const broker = new KeyBroker({ file, encrypt, decrypt });
    assert.deepEqual(await broker.connect('claude', { key: 'sk-ant-wrong-key', address: claude.base }), { error: 'rejected' });
    assert.deepEqual(await broker.connect('claude', { key: '', address: claude.base }), { error: 'noKey' });
    assert.deepEqual(await broker.connect('claude', { key: KEY, address: 'http://example.com' }), { error: 'address' });
    assert.deepEqual(await broker.connect('claude', { key: KEY, address: claude.base }), { provider: 'claude', address: claude.base, method: 'key' });
    const raw = await fs.readFile(file);
    assert.ok(raw.subarray(0, 4).toString() === 'enc:');
    assert.ok(!raw.includes(KEY));
    // A new broker (the app started again) reads it back.
    const again = new KeyBroker({ file, encrypt, decrypt });
    assert.deepEqual(await again.account('claude'), { provider: 'claude', address: claude.base, method: 'key' });
    assert.equal(await again.account('openai'), null);
    let text = '';
    const result = await again.request('claude', 'r1', 'chat', { model: 'claude-sonnet-5', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }], stream: true }, (chunk) => (text += chunk));
    assert.equal(result.status, 200);
    assert.match(text, /event: message_stop/);
    assert.equal(claude.headers[0]!['x-api-key'], KEY);
    await assert.rejects(again.request('claude', 'r2', 'admin', {}, () => undefined), /not allowed/);
    await again.signOut('claude');
    assert.equal(await again.account('claude'), null);
    assert.deepEqual(await again.request('claude', 'r3', 'chat', {}, () => undefined), { status: 401, retryAfter: null });
    await assert.rejects(fs.access(file));
  } finally {
    await claude.close();
    await done();
  }
});

test('without the OS key store a key is kept in memory only, never written', async () => {
  const server = await startMockOpenAI({ keys: ['sk-test-openai-key'] });
  const { file, done } = await tempFile();
  try {
    const broker = new KeyBroker({ file, encrypt: () => null, decrypt });
    assert.deepEqual(await broker.connect('openai', { key: 'sk-test-openai-key', address: server.base }), { provider: 'openai', address: server.base, method: 'key' });
    assert.deepEqual(await broker.account('openai'), { provider: 'openai', address: server.base, method: 'key' });
    await assert.rejects(fs.access(file));
  } finally {
    await server.close();
    await done();
  }
});

test('an OpenAI-compatible server may need no key and have no model list; an unreachable one is refused', async () => {
  const server = await startMockOpenAI({ models: false });
  const { file, done } = await tempFile();
  try {
    const broker = new KeyBroker({ file, encrypt, decrypt });
    assert.deepEqual(await broker.connect('compatible', { address: server.base, model: 'hermes-4', key: '' }), { provider: 'compatible', address: server.base, method: 'key', model: 'hermes-4' });
    assert.deepEqual(await broker.connect('compatible', { address: '' }), { error: 'noAddress' });
    const closed = server.base;
    await server.close();
    assert.deepEqual(await broker.connect('compatible', { address: closed }), { error: 'unreachable' });
  } finally {
    await done();
  }
});
