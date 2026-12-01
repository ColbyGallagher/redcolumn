import assert from 'node:assert/strict';
import test from 'node:test';
import { appCsp as webAppCsp } from '../../web/src/security/csp.ts';
import { appCsp, rewriteIndexCsp, serverConnectSources } from './csp.ts';

test('desktop appCsp matches web appCsp byte-for-byte', () => {
  const cases = [
    { microsoft: false },
    { microsoft: true },
    { microsoft: false, servers: ['https://review.example.com', 'http://127.0.0.1:3000', 'http://localhost:8080'] },
    { microsoft: true, servers: ['https://review.example.com/', 'http://insecure.example.com', 'javascript:alert(1)'] },
  ];
  for (const opts of cases) {
    assert.equal(appCsp(opts), webAppCsp(opts));
  }
});

test('serverConnectSources validates and expands https and loopback http origins to ws(s)', () => {
  assert.deepEqual(
    serverConnectSources([
      'https://review.example.com',
      'https://review.example.com/',
      'http://127.0.0.1:3000',
      'http://localhost:4000',
      'http://[::1]:4000',
      'http://insecure.example.com',
      'ftp://files.example.com',
      'https://user:pass@review.example.com',
    ]),
    [
      'https://review.example.com',
      'wss://review.example.com',
      'http://127.0.0.1:3000',
      'ws://127.0.0.1:3000',
      'http://localhost:4000',
      'ws://localhost:4000',
      'http://[::1]:4000',
      'ws://[::1]:4000',
    ],
  );
});

test('rewriteIndexCsp rewrites the meta CSP while preserving Microsoft enablement', () => {
  const htmlWithoutMs = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${appCsp({ microsoft: false })}"></head></html>`;
  const rewrittenWithoutMs = rewriteIndexCsp(htmlWithoutMs, ['https://review.example.com']);
  assert.ok(rewrittenWithoutMs.includes('https://review.example.com wss://review.example.com'));
  assert.ok(!rewrittenWithoutMs.includes('https://graph.microsoft.com'));

  const htmlWithMs = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${appCsp({ microsoft: true })}"></head></html>`;
  const rewrittenWithMs = rewriteIndexCsp(htmlWithMs, ['https://review.example.com']);
  assert.ok(rewrittenWithMs.includes('https://graph.microsoft.com'));
  assert.ok(rewrittenWithMs.includes('https://review.example.com wss://review.example.com'));
});
