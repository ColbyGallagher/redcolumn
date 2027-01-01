import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { authenticateLocalUser, createLocalUser } from './auth.ts';
import { createDb, type DbHandle } from './db.ts';
import { parseHostAdminRequest, runHostAdminTask, type HostAdminRequest, type HostAdminResult } from './hostAdmin.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { OIDC_NO_PASSWORD_SENTINEL } from './oidcRoutes.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
if (!DATABASE_URL && process.env.REQUIRE_POSTGRES_TESTS === '1') {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

const OLD = 'old password 1';
const NEW = 'new password 2';

describe('the account tasks of a hosting computer', { skip: !DATABASE_URL }, () => {
  const name = `rc_accounts_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const url = () => {
    const at = new URL(DATABASE_URL!);
    at.pathname = `/${name}`;
    return at.toString();
  };
  let admin: DbHandle;
  let handle: DbHandle;
  const log = createLogger('silent');
  const lines: string[] = [];

  const run = async (request: Record<string, unknown>): Promise<HostAdminResult> => {
    const parsed = parseHostAdminRequest(JSON.stringify({ databaseUrl: url(), ...request }));
    assert.ok(parsed.ok, JSON.stringify(parsed));
    const result = await runHostAdminTask(parsed.request as HostAdminRequest, log);
    lines.push(JSON.stringify(result));
    return result;
  };
  const user = async (email: string, role: 'user' | 'admin', name: string) => (await createLocalUser(handle.db, { email, name, password: OLD, role })).id;
  const errorOf = (result: HostAdminResult) => (result.ok ? null : result.error.code);

  before(async () => {
    admin = createDb(DATABASE_URL!);
    await admin.pool.query(`CREATE DATABASE ${name}`);
    handle = createDb(url());
    await runMigrations(handle.pool);
    await user('zoe@example.test', 'user', 'Zoe Sample');
    await user('max@example.test', 'admin', 'Max Sample');
    const off = await user('off@example.test', 'user', 'Off Sample');
    await handle.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [off]);
    const sso = await user('sso@example.test', 'user', 'Sso Sample');
    await handle.pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [sso, OIDC_NO_PASSWORD_SENTINEL]);
    const two = await user('two@example.test', 'user', 'Two Sample');
    await handle.pool.query('INSERT INTO user_totp (user_id, secret_ciphertext, enabled_at) VALUES ($1, $2, now())', [two, 'fictional']);
    await handle.pool.query("UPDATE users SET locked_until = now() + interval '1 hour', failed_login_attempts = 5 WHERE id = $1", [two]);
  });

  after(async () => {
    await handle?.close();
    await admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });

  it('lists the accounts, admins first, and no password or hash', async () => {
    const result = await run({ task: 'listAccounts' });
    assert.ok(result.ok && result.task === 'listAccounts', JSON.stringify(result));
    assert.equal(result.count, 5);
    const plain = { admin: false, disabled: false, locked: false, twoFactor: false, provider: false };
    assert.deepEqual(result.accounts, [
      { ...plain, name: 'Max Sample', email: 'max@example.test', admin: true },
      { ...plain, name: 'Off Sample', email: 'off@example.test', disabled: true },
      { ...plain, name: 'Sso Sample', email: 'sso@example.test', provider: true },
      { ...plain, name: 'Two Sample', email: 'two@example.test', twoFactor: true, locked: true },
      { ...plain, name: 'Zoe Sample', email: 'zoe@example.test' },
    ]);
    assert.doesNotMatch(lines.join(), /argon2|old password/);
  });

  it('resets a password, ends the sessions and the lockout, and keeps two-factor', async () => {
    await handle.pool.query(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at) SELECT $1, id, 'x', now() + interval '1 day' FROM users WHERE email_lower = 'two@example.test'",
      [randomUUID()],
    );
    const result = await run({ task: 'resetPassword', email: ' Two@Example.test ', password: NEW });
    assert.deepEqual(result, { ok: true, task: 'resetPassword' });
    assert.ok(await authenticateLocalUser(handle.db, 'two@example.test', NEW));
    assert.equal(await authenticateLocalUser(handle.db, 'two@example.test', OLD), null);
    const { rows } = await handle.pool.query<{ live: string; locked: Date | null; totp: string }>(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL) AS live, locked_until AS locked,
         (SELECT COUNT(*) FROM user_totp) AS totp FROM users WHERE email_lower = 'two@example.test'`,
    );
    assert.deepEqual([rows[0]!.live, rows[0]!.locked, rows[0]!.totp], ['0', null, '1']);
  });

  it('does not enable a disabled account or give a provider account a password', async () => {
    assert.equal(errorOf(await run({ task: 'resetPassword', email: 'off@example.test', password: NEW })), 'account_disabled');
    assert.equal(errorOf(await run({ task: 'resetPassword', email: 'sso@example.test', password: NEW })), 'account_provider');
    assert.equal(errorOf(await run({ task: 'resetPassword', email: 'nobody@example.test', password: NEW })), 'no_account');
    assert.equal(await authenticateLocalUser(handle.db, 'off@example.test', NEW), null);
    const { rows } = await handle.pool.query<{ hash: string; off: Date | null }>("SELECT password_hash AS hash, disabled_at AS off FROM users WHERE email_lower IN ('off@example.test', 'sso@example.test') ORDER BY email_lower");
    assert.ok(rows[0]!.off);
    assert.equal(rows[1]!.hash, OIDC_NO_PASSWORD_SENTINEL);
  });

  it('adds a server admin, and says when the address is taken', async () => {
    const request = { task: 'addAdmin', email: 'new@example.test', name: 'New Sample', password: NEW };
    assert.deepEqual(await run(request), { ok: true, task: 'addAdmin' });
    assert.equal((await authenticateLocalUser(handle.db, 'new@example.test', NEW))?.isAdmin, true);
    assert.equal(errorOf(await run({ ...request, email: 'NEW@example.test' })), 'user_exists');
  });

  it('refuses a short password and a field it does not know', () => {
    for (const request of [
      { task: 'resetPassword', email: 'zoe@example.test', password: 'short' },
      { task: 'addAdmin', email: 'zoe', name: 'Zoe', password: NEW },
      { task: 'listAccounts', email: 'zoe@example.test' },
    ]) {
      assert.equal(parseHostAdminRequest(JSON.stringify({ databaseUrl: url(), ...request })).ok, false, request.task);
    }
  });
});
