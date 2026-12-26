import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { HOST_SETTINGS, parseToServer } from './hostMessages.ts';

const tls = { key: '-----BEGIN PRIVATE KEY-----\nk\n', cert: '-----BEGIN CERTIFICATE-----\nc\n' };
const env = { DATABASE_URL: 'postgres://127.0.0.1/x', BLOB_DIR: 'blobs' };

describe('messages from the app', () => {
  it('takes each of the four types', () => {
    const start = { type: 'start', env, tls };
    assert.deepEqual(parseToServer(start), { message: start });
    assert.deepEqual(parseToServer({ type: 'tls', ...tls }), { message: { type: 'tls', ...tls } });
    assert.deepEqual(parseToServer({ type: 'status', extra: 1 }), { message: { type: 'status' } });
    assert.deepEqual(parseToServer({ type: 'stop' }), { message: { type: 'stop' } });
  });

  it('takes exactly the settings the app is to send', () => {
    assert.deepEqual([...HOST_SETTINGS].sort(), [
      'AUTO_MIGRATE', 'BLOB_DIR', 'COOKIE_SECURE', 'DATABASE_URL', 'DESKTOP_DIRECT_AUTH',
      'HOST', 'PORT', 'PUBLIC_ORIGIN', 'TOTP_ENCRYPTION_KEY', 'TRUST_PROXY',
    ]);
  });

  it('ignores what is not a message it knows', () => {
    for (const value of [null, undefined, 1, 'stop', [], {}, { type: 'restart' }, { type: 5 }]) {
      assert.equal(parseToServer(value), null, JSON.stringify(value));
    }
  });

  it('takes a status request that names one person to leave out', () => {
    assert.deepEqual(parseToServer({ type: 'status', except: 'u1' }), { message: { type: 'status', except: 'u1' } });
    for (const except of [4, '', 'x'.repeat(101), null]) assert.deepEqual(parseToServer({ type: 'status', except }), { message: { type: 'status' } });
  });

  it('takes an identity, in the start message or alone, and leaves a bad one out of a start', () => {
    const identity = { id: 'h'.repeat(43), name: 'Studio PC', addresses: ['studio-pc:47321'] };
    assert.deepEqual(parseToServer({ type: 'identity', ...identity, extra: 1 }), { message: { type: 'identity', ...identity } });
    assert.deepEqual(parseToServer({ type: 'start', env, tls, identity }), { message: { type: 'start', env, tls, identity } });
    for (const bad of [null, 'x', { ...identity, addresses: 'studio-pc:47321' }, { ...identity, name: 4 }, { ...identity, addresses: [4] }]) {
      assert.deepEqual(parseToServer({ type: 'start', env, tls, identity: bad }), { message: { type: 'start', env, tls } });
    }
    assert.equal(parseToServer({ type: 'identity', id: 'x' }), null);
  });

  it('refuses a start or tls message of the wrong shape, without repeating what it held', () => {
    const secret = 'fictional-secret-value';
    const bad: unknown[] = [
      { type: 'start', tls },
      { type: 'start', env: [secret], tls },
      { type: 'start', env: { ...env, WEB_DIST_DIR: secret }, tls },
      { type: 'start', env: { ...env, [secret]: 'x' }, tls },
      { type: 'start', env: { ...env, PORT: 3000 }, tls },
      { type: 'start', env: { ...env, PORT: `1\0${secret}` }, tls },
      { type: 'start', env: { BLOB_DIR: 'blobs' }, tls },
      { type: 'start', env: { DATABASE_URL: secret, BLOB_DIR: ' ' }, tls },
      { type: 'start', env },
      { type: 'start', env, tls: { key: secret, cert: tls.cert } },
      { type: 'tls', key: tls.key },
      { type: 'tls', key: secret, cert: secret },
    ];
    for (const value of bad) {
      const parsed = parseToServer(value);
      assert.ok(parsed && 'invalid' in parsed, JSON.stringify(value));
      assert.equal(parsed.invalid, (value as { type: string }).type);
      assert.ok(!parsed.reason.includes(secret), parsed.reason);
    }
  });

  it('imports nothing, so the desktop app can hold a copy', () => {
    assert.doesNotMatch(readFileSync(new URL('./hostMessages.ts', import.meta.url), 'utf8'), /^\s*(import|export .* from)\b/m);
  });
});

describe('who may create projects', () => {
  const env = { DATABASE_URL: 'postgres://localhost/x', BLOB_DIR: 'blobs' };
  const tls = { key: '-----BEGIN PRIVATE KEY-----', cert: '-----BEGIN CERTIFICATE-----' };

  it('takes the two values, in the start message and afterwards, and nothing else', () => {
    for (const projectCreation of ['everyone', 'admins']) {
      const start = { type: 'start', env, tls, projectCreation };
      assert.deepEqual(parseToServer(start), { message: start });
      assert.deepEqual(parseToServer({ type: 'project-creation', value: projectCreation, extra: 1 }), {
        message: { type: 'project-creation', value: projectCreation },
      });
    }
    for (const value of [undefined, 'Everyone', 'nobody', true]) assert.equal(parseToServer({ type: 'project-creation', value }), null, String(value));
    for (const projectCreation of ['nobody', 1, null]) {
      assert.equal((parseToServer({ type: 'start', env, tls, projectCreation }) as { invalid?: string }).invalid, 'start', String(projectCreation));
    }
  });
});
