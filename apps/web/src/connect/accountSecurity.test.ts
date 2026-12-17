import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeSessionDevice,
  groupTotpSecret,
  isAuthenticatorCode,
  normalizeMfaCode,
  recoveryCodesText,
  sortSessions,
} from './accountSecurity.ts';
import { describeAuthError } from './authErrors.ts';
import { createServerClient, MfaRequiredError, ServerClientError, type AccountSession } from './client.ts';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const user = { id: 'u-1', email: 'ada@northbridge.example', name: 'Ada Reviewer', role: 'user' as const, isAdmin: false };

interface Call {
  url: string;
  method: string;
  body: unknown;
  credentials?: RequestCredentials;
}

/** A client over a fake server that answers by `handler` and records what was asked. */
function fakeClient(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  const client = createServerClient(async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      credentials: init?.credentials,
    };
    calls.push(call);
    return handler(call);
  });
  return { client, calls };
}

describe('signing in with two-factor authentication', () => {
  it('throws MfaRequiredError carrying the challenge when the password is right but a code is owed', async () => {
    const { client, calls } = fakeClient(() => json({ mfaRequired: true, challengeToken: 'chal_abc', expiresAt: '2026-12-06T10:05:00.000Z' }));
    await assert.rejects(
      () => client.login('ada@northbridge.example', 'fictional-pass-123'),
      (err: unknown) => err instanceof MfaRequiredError && err.challengeToken === 'chal_abc' && err.code === 'mfa_required',
    );
    assert.deepEqual(calls[0]!.body, { email: 'ada@northbridge.example', password: 'fictional-pass-123' });
  });

  it('is still a plain sign-in for an account without it', async () => {
    const { client } = fakeClient(() => json({ user }));
    assert.deepEqual(await client.login('ada@northbridge.example', 'fictional-pass-123'), user);
  });

  it('finishes with the challenge and a code, and returns the signed-in user', async () => {
    const { client, calls } = fakeClient(() => json({ user, sessionId: 's-1', expiresAt: '2026-12-13T00:00:00.000Z' }));
    assert.deepEqual(await client.verifyMfa('chal_abc', '123456'), user);
    assert.equal(calls[0]!.url, '/api/auth/totp/verify');
    assert.equal(calls[0]!.method, 'POST');
    assert.deepEqual(calls[0]!.body, { challengeToken: 'chal_abc', code: '123456' });
    assert.equal(calls[0]!.credentials, 'same-origin');
  });

  it('turns a refused code and an expired challenge into errors the screen can word', async () => {
    const wrong = fakeClient(() => json({ error: 'invalid_code' }, 401));
    await assert.rejects(
      () => wrong.client.verifyMfa('chal_abc', '000000'),
      (err: unknown) => err instanceof ServerClientError && err.status === 401 && err.code === 'invalid_code',
    );
    assert.match(describeAuthError(new ServerClientError(401, 'invalid_code')), /code was not accepted/);
    assert.match(describeAuthError(new ServerClientError(401, 'invalid_challenge')), /sign-in expired/);
    assert.match(describeAuthError(new ServerClientError(503, 'totp_unavailable')), /not available on this server/);
    assert.match(describeAuthError(new ServerClientError(429, 'rate_limited')), /Too many attempts/);
  });
});

describe('two-factor setup client', () => {
  it('reads status, starts setup, confirms with a code, and disables with a password and code', async () => {
    const { client, calls } = fakeClient(({ url }) => {
      if (url === '/api/auth/totp/status') return json({ enabled: false, remainingRecoveryCodes: 0, available: true });
      if (url === '/api/auth/totp/setup') {
        return json({ secret: 'JBSWY3DPEHPK3PXP', otpauthUri: 'otpauth://totp/redcolumn:ada?secret=JBSWY3DPEHPK3PXP', issuer: 'redcolumn', account: 'ada@northbridge.example' });
      }
      if (url === '/api/auth/totp/confirm') return json({ enabled: true, recoveryCodes: ['K7MQ-4XH9', 'B3NP-R8WT'] });
      if (url === '/api/auth/totp/disable') return json({ enabled: false });
      return json({ error: 'not_found' }, 404);
    });

    assert.deepEqual(await client.totpStatus(), { enabled: false, remainingRecoveryCodes: 0, available: true });
    const setup = await client.totpSetup('fictional-pass-123');
    assert.equal(setup.secret, 'JBSWY3DPEHPK3PXP');
    assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
    assert.deepEqual(await client.totpConfirm('123456'), ['K7MQ-4XH9', 'B3NP-R8WT']);
    await client.totpDisable('fictional-pass-123', '654321');

    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET /api/auth/totp/status', 'POST /api/auth/totp/setup', 'POST /api/auth/totp/confirm', 'POST /api/auth/totp/disable'],
    );
    assert.deepEqual(calls[1]!.body, { password: 'fictional-pass-123' });
    assert.deepEqual(calls[2]!.body, { code: '123456' });
    assert.deepEqual(calls[3]!.body, { password: 'fictional-pass-123', code: '654321' });
  });

  it('surfaces a wrong confirmation code and an already-enabled account', async () => {
    const { client } = fakeClient(({ url }) =>
      url === '/api/auth/totp/confirm' ? json({ error: 'invalid_code' }, 400) : json({ error: 'totp_already_enabled' }, 409),
    );
    await assert.rejects(
      () => client.totpConfirm('000000'),
      (err: unknown) => err instanceof ServerClientError && err.code === 'invalid_code',
    );
    await assert.rejects(
      () => client.totpSetup('fictional-pass-123'),
      (err: unknown) => err instanceof ServerClientError && err.status === 409 && err.code === 'totp_already_enabled',
    );
  });
});

describe('account sessions client', () => {
  const sessions: AccountSession[] = [
    { id: 'a', kind: 'web', createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-05T10:00:00.000Z', expiresAt: '2026-12-08T00:00:00.000Z', userAgent: 'Firefox/130', isCurrent: false },
    { id: 'b', kind: 'web', createdAt: '2026-12-02T00:00:00.000Z', lastSeenAt: '2026-12-04T10:00:00.000Z', expiresAt: '2026-12-09T00:00:00.000Z', userAgent: 'Chrome/130', isCurrent: true },
  ];

  it('lists sessions, ends one by id, and ends all', async () => {
    const { client, calls } = fakeClient(({ url }) => (url === '/api/auth/sessions' ? json({ sessions }) : json({ ok: true })));
    assert.deepEqual(await client.listAccountSessions(), sessions);
    await client.revokeAccountSession('a/b c');
    await client.revokeAllAccountSessions();
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      ['GET /api/auth/sessions', 'DELETE /api/auth/sessions/a%2Fb%20c', 'POST /api/auth/sessions/revoke-all'],
    );
  });

  it('reports a session that is already gone', async () => {
    const { client } = fakeClient(() => json({ error: 'not_found' }, 404));
    await assert.rejects(
      () => client.revokeAccountSession('gone'),
      (err: unknown) => err instanceof ServerClientError && err.status === 404,
    );
  });

  it('puts the current session first, then the most recently used', () => {
    const more: AccountSession = { ...sessions[0]!, id: 'c', lastSeenAt: '2026-12-05T12:00:00.000Z' };
    assert.deepEqual(
      sortSessions([sessions[0]!, more, sessions[1]!]).map((s) => s.id),
      ['b', 'c', 'a'],
    );
  });
});

describe('describing a session', () => {
  const web = (userAgent: string | null) => describeSessionDevice({ kind: 'web', userAgent });

  it('names the browser and system from a user agent', () => {
    assert.equal(web('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0'), 'Firefox on Windows');
    assert.equal(
      web('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15'),
      'Safari on macOS',
    );
    // Edge and Chrome both say Chrome; Edge says so too and wins.
    assert.equal(
      web('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0'),
      'Edge on Windows',
    );
    assert.equal(
      web('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'),
      'Chrome on Windows',
    );
    assert.equal(web('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36'), 'Chrome on Android');
  });

  it('falls back sensibly when there is little to go on', () => {
    assert.equal(web('Mozilla/5.0 (X11; Linux x86_64)'), 'Browser on Linux');
    assert.equal(web('curl/8.0'), 'Unknown browser');
    assert.equal(web(null), 'Unknown browser');
  });

  it('names a desktop device by what it was called', () => {
    assert.equal(describeSessionDevice({ kind: 'desktop', userAgent: 'Site office laptop' }), 'Desktop app on Site office laptop');
    assert.equal(describeSessionDevice({ kind: 'desktop', userAgent: null }), 'Desktop app');
  });
});

describe('code entry helpers', () => {
  it('removes the spaces authenticator apps put in a code, and upper-cases a recovery code', () => {
    assert.equal(normalizeMfaCode(' 123 456 ', 'authenticator'), '123456');
    assert.equal(normalizeMfaCode(' k7mq-4xh9 ', 'recovery'), 'K7MQ-4XH9');
  });

  it('tells an authenticator code from anything else', () => {
    assert.equal(isAuthenticatorCode('123456'), true);
    assert.equal(isAuthenticatorCode('123 456'), true);
    assert.equal(isAuthenticatorCode('12345'), false);
    assert.equal(isAuthenticatorCode('K7MQ-4XH9'), false);
  });

  it('shows the setup key in groups of four and the recovery codes one to a line', () => {
    assert.equal(groupTotpSecret('JBSWY3DPEHPK3PXP'), 'JBSW Y3DP EHPK 3PXP');
    assert.equal(groupTotpSecret('ABCDEFGHIJ'), 'ABCD EFGH IJ');
    assert.equal(groupTotpSecret('ABCD'), 'ABCD');
    assert.equal(recoveryCodesText(['K7MQ-4XH9', 'B3NP-R8WT']), 'K7MQ-4XH9\nB3NP-R8WT');
  });
});
