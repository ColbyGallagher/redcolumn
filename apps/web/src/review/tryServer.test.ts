import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerClientError } from '../connect/client.ts';
import type { ServerWorkspace } from './serverWorkspace.ts';
import { outcomeOf, tryServer, worstOf } from './tryServer.ts';

function workspace(snapshot: Record<string, unknown>, lastCheckError: unknown = null, userId: string | null = 'u1') {
  return {
    userId,
    reconnect: async () => {},
    refreshAll: async () => {},
    lastCheckError,
    getSnapshot: () => ({ phase: 'signed-in', offline: null, needsServer: false, listError: null, ...snapshot }),
  } as unknown as ServerWorkspace;
}

test('a try says whether it got through, did not reach the server, met an error or found nobody signed in', async () => {
  const broken = new ServerClientError(500, 'internal_error');
  for (const [made, outcome] of [
    [workspace({}), 'connected'],
    [workspace({ offline: { since: 1 } }), 'unreached'],
    [workspace({ phase: 'unreachable' }), 'unreached'],
    // Asked who is signed in, or for the list, and answered with an error.
    [workspace({ phase: 'unreachable' }, broken), 'error'],
    [workspace({ listError: broken }), 'error'],
    [workspace({ phase: 'signed-out' }), 'signed-out'],
    // Nobody was signed in: being asked to sign in is getting through.
    [workspace({ phase: 'signed-out' }, null, null), 'connected'],
    // Signed out only because this device's copy is too old, with the server still not reached.
    [workspace({ phase: 'signed-out', needsServer: true }), 'unreached'],
  ] as const) {
    assert.equal(await tryServer(made, 'refresh'), outcome, JSON.stringify(made.getSnapshot()));
  }
});

test('what went wrong with one request is told apart the same way', () => {
  assert.equal(outcomeOf(new ServerClientError(401, 'unauthenticated')), 'signed-out');
  assert.equal(outcomeOf(new ServerClientError(503, 'unavailable')), 'unreached');
  assert.equal(outcomeOf(new TypeError('fetch failed')), 'unreached');
  assert.equal(outcomeOf(new DOMException('late', 'TimeoutError')), 'unreached');
  assert.equal(outcomeOf(new ServerClientError(403, 'forbidden')), 'error');
  assert.equal(outcomeOf(new SyntaxError('not JSON')), 'error');
});

test('of several parts read, what is said never claims no answer where one of them answered', () => {
  assert.equal(worstOf(['connected', 'connected']), 'connected');
  assert.equal(worstOf(['unreached', 'connected']), 'unreached');
  assert.equal(worstOf(['unreached', 'error']), 'error');
  assert.equal(worstOf(['error', 'signed-out']), 'signed-out');
});
