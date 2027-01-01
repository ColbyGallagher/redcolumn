import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, mock, test } from 'node:test';
import { writeAtomic } from '../atomic';
import { makeTempDir, removeTempDir } from '../safe';
import {
  acquireInstanceLock,
  databaseUnopenable,
  hostPaths,
  instanceExists,
  loadOrCreateSecrets,
  parseHostConfig,
  readHostConfig,
  readSecrets,
  removeSetupRecord,
  setAsideDatabase,
  setupPending,
  writeHostConfig,
  writeSetupRecord,
  type HostConfig,
  type HostPaths,
  type SecretCipher,
} from './config';

/** Stands in for safeStorage: reversible, and not the plain text on disk. */
const flip = (bytes: Buffer) => Buffer.from(bytes.map((b) => b ^ 0x5a));
const cipher: SecretCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => flip(Buffer.from(text)),
  decryptString: (bytes) => flip(bytes).toString(),
};
const unavailable: SecretCipher = { ...cipher, isEncryptionAvailable: () => false };

const config: HostConfig = {
  version: 1,
  hostId: 'a'.repeat(43),
  displayName: 'Studio PC',
  createdAt: '2026-01-02T03:04:05.000Z',
  port: 47321,
  postgres: { build: '17.12-1', port: 51877 },
  startWithWindows: false,
  keepAwake: true,
  projectCreation: 'admins',
  backup: { folder: null, time: '12:30', keepDaily: 7, keepWeekly: 4, lastSuccess: null, lastError: null, recoveryKeyConfirmed: false },
};

async function within(fn: (paths: HostPaths) => Promise<void>) {
  const dir = makeTempDir('redcolumn-config-');
  try {
    await fn(hostPaths(dir));
  } finally {
    removeTempDir(dir);
  }
}

async function put(file: string, text: string | Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

const exists = (file: string) => fs.stat(file).then(() => true, () => false);

test('the setup record is there from the time it is written until it is removed', () =>
  within(async (paths) => {
    assert.equal(await setupPending(paths), false);
    await writeSetupRecord(paths);
    assert.equal(await setupPending(paths), true);
    assert.equal(await instanceExists(paths), false, 'it is not data');
    // Whatever is in it.
    await fs.writeFile(paths.setupJson, '');
    assert.equal(await setupPending(paths), true);
    await removeSetupRecord(paths);
    assert.equal(await setupPending(paths), false);
    await removeSetupRecord(paths);
    // Something that cannot be removed is said, not passed over.
    await fs.mkdir(path.join(paths.setupJson, 'held'), { recursive: true });
    await assert.rejects(removeSetupRecord(paths), { code: 'config_write_failed' });
  }));

test('a database is put aside, never deleted, only if setup did not finish, nothing is stored and its secrets cannot be read', () =>
  within(async (paths) => {
    const marker = path.join(paths.pgdata, 'PG_VERSION');
    const blob = path.join(paths.blobs, 'sheet');
    const aside = async () => (await fs.readdir(paths.instance)).filter((name) => name.startsWith('pgdata.unopenable-'));
    const kept = async (why: string) => {
      assert.equal(await databaseUnopenable(paths, cipher), false, why);
      await setAsideDatabase(paths, cipher);
      assert.ok(await exists(marker), why);
    };
    await put(marker, '17');
    await kept('no setup record');
    await writeSetupRecord(paths);
    await put(blob, 'x');
    await kept('stored files');
    await fs.rm(paths.blobs, { recursive: true });
    await writeHostConfig(paths, config);
    await kept('host.json');
    await fs.rm(paths.hostJson);
    await removeSetupRecord(paths);
    await loadOrCreateSecrets(paths, cipher).catch(() => undefined);
    await writeSetupRecord(paths);
    // Secrets that can be read open it.
    await fs.rm(paths.pgdata, { recursive: true });
    await loadOrCreateSecrets(paths, cipher);
    await put(marker, '17');
    await kept('readable secrets');

    for (const lose of [() => fs.rm(paths.secrets), () => fs.writeFile(paths.secrets, 'damaged')]) {
      await put(marker, '17');
      await lose();
      assert.equal(await databaseUnopenable(paths, cipher), true);
      await setAsideDatabase(paths, cipher);
      assert.equal(await exists(marker), false);
      await loadOrCreateSecrets(paths, cipher);
    }
    const names = await aside();
    assert.equal(names.length, 2);
    for (const name of names) assert.equal(await fs.readFile(path.join(paths.instance, name, 'PG_VERSION'), 'utf8'), '17');
  }));

test('the folders are those of the plan', () => {
  const base = path.resolve('local');
  const paths = hostPaths(base);
  const instance = path.join(base, 'redcolumn-host', 'instance');
  assert.equal(paths.hostJson, path.join(instance, 'host.json'));
  assert.equal(paths.secrets, path.join(instance, 'secrets.bin'));
  assert.equal(paths.pgdata, path.join(instance, 'pgdata'));
  assert.equal(paths.blobs, path.join(instance, 'blobs'));
  assert.equal(paths.postgresLog, path.join(instance, 'logs', 'postgres.log'));
  assert.equal(paths.serverLog, path.join(instance, 'logs', 'server.log'));
  assert.equal(paths.staging, path.join(instance, 'staging'));
  assert.equal(paths.postgresBuild('17.12-1'), path.join(base, 'redcolumn-host', 'postgres', '17.12-1'));
});

describe('host.json', () => {
  test('is written and read back, without unknown fields', () =>
    within(async (paths) => {
      assert.equal(await readHostConfig(paths), null);
      await writeHostConfig(paths, { ...config, extra: 'dropped' } as HostConfig);
      assert.deepEqual(await readHostConfig(paths), config);
      assert.deepEqual(await fs.readdir(paths.instance), ['host.json']);
    }));

  test('keeps that hosting carrying on has been said', () =>
    within(async (paths) => {
      await writeHostConfig(paths, { ...config, saidStillHosting: true });
      assert.equal((await readHostConfig(paths))?.saidStillHosting, true);
    }));

  test('keeps that others may connect, and that another device once did', () =>
    within(async (paths) => {
      await writeHostConfig(paths, config);
      assert.equal((await readHostConfig(paths))?.allowNetwork, undefined);
      assert.equal((await readHostConfig(paths))?.deviceConnected, undefined);
      await writeHostConfig(paths, { ...config, allowNetwork: true, deviceConnected: true });
      assert.equal((await readHostConfig(paths))?.allowNetwork, true);
      assert.equal((await readHostConfig(paths))?.deviceConnected, true);
    }));

  const bad: [string, unknown][] = [
    ['hostId', 'short'],
    ['hostId', `${'a'.repeat(42)}/`],
    ['displayName', ''],
    ['displayName', 'two\nlines'],
    ['createdAt', 'yesterday'],
    ['port', 80],
    ['port', 65536],
    ['port', 47321.5],
    ['postgres', null],
    ['postgres.build', '..\\..\\x'],
    ['postgres.port', '51877'],
    ['startWithWindows', 1],
    ['keepAwake', undefined],
    ['backup', []],
    ['backup.folder', 5],
    ['backup.time', '24:00'],
    ['backup.keepDaily', -1],
    ['backup.keepWeekly', 1.5],
    ['backup.lastSuccess', 'soon'],
    ['backup.lastError', {}],
    ['backup.recoveryKeyConfirmed', 'yes'],
  ];
  test('refuses every bad field, and keeps the file', () =>
    within(async (paths) => {
      for (const [name, value] of bad) {
        const copy = structuredClone(config) as unknown as Record<string, any>;
        const [outer, inner] = name.split('.') as [string, string?];
        if (inner) copy[outer][inner] = value;
        else copy[outer] = value;
        const text = JSON.stringify(copy);
        await put(paths.hostJson, text);
        await assert.rejects(readHostConfig(paths), { code: 'config_damaged' }, `${name} = ${JSON.stringify(value)}`);
        await assert.rejects(writeHostConfig(paths, config), { code: 'config_damaged' });
        assert.equal(await fs.readFile(paths.hostJson, 'utf8'), text);
      }
    }));

  test('tells a newer version from damage, and overwrites neither', () =>
    within(async (paths) => {
      for (const [text, code] of [
        [JSON.stringify({ ...config, version: 2 }), 'config_unknown_version'],
        ['{"version":', 'config_damaged'],
        ['null', 'config_damaged'],
        ['', 'config_damaged'],
      ] as const) {
        await put(paths.hostJson, text);
        await assert.rejects(readHostConfig(paths), { code });
        await assert.rejects(writeHostConfig(paths, config), { code });
        assert.equal(await fs.readFile(paths.hostJson, 'utf8'), text);
      }
    }));

  test('calls only a higher whole version newer', () =>
    within(async (paths) => {
      for (const version of [0, 1.5, -2, '2', null]) {
        await put(paths.hostJson, JSON.stringify({ ...config, version }));
        await assert.rejects(readHostConfig(paths), { code: 'config_damaged' }, `version ${version}`);
      }
    }));

  test('keeps an error message usable, whatever it holds', () =>
    within(async (paths) => {
      for (const [given, kept] of [
        ['disk full\r\nat line 2\n', 'disk full at line 2'],
        ['\n\t', null],
        ['x'.repeat(2000), 'x'.repeat(1000)],
      ]) {
        await writeHostConfig(paths, { ...config, backup: { ...config.backup, lastError: given as string } });
        assert.equal((await readHostConfig(paths))!.backup.lastError, kept);
        await put(paths.hostJson, JSON.stringify({ ...config, backup: { ...config.backup, lastError: given } }));
        assert.equal((await readHostConfig(paths))!.backup.lastError, kept);
      }
    }));

  test('does not write a bad value over a good file', () =>
    within(async (paths) => {
      await writeHostConfig(paths, config);
      await assert.rejects(writeHostConfig(paths, { ...config, port: Number.NaN }), { code: 'config_damaged' });
      assert.deepEqual(await readHostConfig(paths), config);
    }));
});

describe('secrets.bin', () => {
  test('is made once, encrypted, with what each user of it needs', () =>
    within(async (paths) => {
      const secrets = await loadOrCreateSecrets(paths, cipher);
      assert.deepEqual(await loadOrCreateSecrets(paths, cipher), secrets);
      assert.equal(Buffer.from(secrets.postgresPassword, 'base64url').length, 32);
      assert.equal(Buffer.from(secrets.backupKey, 'base64url').length, 32);
      assert.ok(secrets.totpEncryptionKey.length >= 16);
      assert.equal(createPrivateKey(secrets.tlsPrivateKey).asymmetricKeyDetails?.namedCurve, 'prime256v1');
      assert.equal(new Set(Object.values(secrets)).size, 4);
      const onDisk = (await fs.readFile(paths.secrets)).toString('latin1');
      for (const value of Object.values(secrets)) assert.ok(!onDisk.includes(value.slice(0, 20)));
    }));

  test('is never written in plain text when encryption is unavailable or fails', () =>
    within(async (paths) => {
      await assert.rejects(loadOrCreateSecrets(paths, unavailable), { code: 'encryption_unavailable' });
      const failing: SecretCipher = { ...cipher, encryptString: (text) => { throw new Error(text); } };
      await assert.rejects(loadOrCreateSecrets(paths, failing), (err: Error) => err.message === 'encryption_unavailable');
      assert.equal(await exists(paths.secrets), false);
    }));

  test('is not replaced when it cannot be used', () =>
    within(async (paths) => {
      await loadOrCreateSecrets(paths, cipher);
      // Setup finished here, so not even a file that cannot be decrypted is set aside.
      await put(paths.hostJson, 'x');
      const good = await fs.readFile(paths.secrets);
      const secret = 'do-not-show-this-secret-value';
      const sealed = (text: string) => Buffer.concat([Buffer.from('enc:'), cipher.encryptString(text)]);
      const cases: [Buffer, SecretCipher, string][] = [
        [good, unavailable, 'encryption_unavailable'],
        [good, { ...cipher, decryptString: () => { throw new Error(secret); } }, 'secrets_undecryptable'],
        [Buffer.from(secret), cipher, 'secrets_damaged'],
        [Buffer.alloc(0), cipher, 'secrets_damaged'],
        [sealed(`{"version":1,"postgresPassword":"${secret}`), cipher, 'secrets_damaged'],
        [sealed(JSON.stringify({ version: 1, postgresPassword: secret })), cipher, 'secrets_damaged'],
        [sealed(JSON.stringify({ version: 2 })), cipher, 'secrets_unknown_version'],
        [sealed('null'), cipher, 'secrets_damaged'],
        [sealed(JSON.stringify({ version: 0 })), cipher, 'secrets_damaged'],
        [sealed(JSON.stringify({ version: 1.5 })), cipher, 'secrets_damaged'],
      ];
      for (const [content, used, code] of cases) {
        await fs.writeFile(paths.secrets, content);
        await assert.rejects(loadOrCreateSecrets(paths, used), (err: Error & { code: string; cause?: unknown }) => {
          assert.equal(err.code, code);
          assert.ok(!`${err.message}${err.stack}`.includes(secret));
          assert.equal(err.cause, undefined);
          return true;
        });
        assert.deepEqual(await fs.readFile(paths.secrets), content);
      }
    }));

  for (const [what, file] of [
    ['host.json', (p: HostPaths) => p.hostJson],
    ['a database', (p: HostPaths) => path.join(p.pgdata, 'PG_VERSION')],
    ['stored files', (p: HostPaths) => path.join(p.blobs, 'ab')],
  ] as const) {
    test(`is not made anew when it is lost and there is already ${what}`, () =>
      within(async (paths) => {
        await put(file(paths), 'x');
        await assert.rejects(loadOrCreateSecrets(paths, cipher), { code: 'secrets_missing' });
        await assert.rejects(readSecrets(paths, cipher), { code: 'secrets_missing' });
        assert.equal(await exists(paths.secrets), false);
      }));
  }

  /** Stands in for a Windows profile that can no longer open what it sealed. */
  const lost: SecretCipher = {
    ...cipher,
    decryptString: () => {
      throw new Error('another profile');
    },
  };
  const aside = async (paths: HostPaths) =>
    (await fs.readdir(paths.instance)).filter((n) => n.startsWith('secrets.bin.unreadable-')).map((n) => path.join(paths.instance, n));

  test('sets a file it cannot decrypt aside when there is no instance, and keeps every one', () =>
    within(async (paths) => {
      // What setup leaves before there is an instance: empty folders, and a half-made database.
      await fs.mkdir(paths.pgdata, { recursive: true });
      await fs.mkdir(paths.blobs);
      await put(path.join(paths.staging, 'pgdata-new', 'PG_VERSION'), '17');
      const first = await loadOrCreateSecrets(paths, cipher);
      const firstFile = await fs.readFile(paths.secrets);
      const second = await loadOrCreateSecrets(paths, lost);
      assert.notEqual(second.postgresPassword, first.postgresPassword);
      assert.deepEqual(await readSecrets(paths, cipher), second);
      const [kept] = await aside(paths);
      assert.deepEqual(await fs.readFile(kept!), firstFile);
      const secondFile = await fs.readFile(paths.secrets);
      await loadOrCreateSecrets(paths, lost);
      const all = await Promise.all((await aside(paths)).map((file) => fs.readFile(file)));
      assert.equal(all.length, 2);
      for (const old of [firstFile, secondFile]) assert.ok(all.some((file) => file.equals(old)));
    }));

  for (const [what, file] of [
    ['host.json', (p: HostPaths) => p.hostJson],
    ['a database', (p: HostPaths) => path.join(p.pgdata, 'PG_VERSION')],
    ['stored files', (p: HostPaths) => path.join(p.blobs, 'ab')],
  ] as const) {
    test(`keeps a file it cannot decrypt where it is when there is ${what}`, () =>
      within(async (paths) => {
        await loadOrCreateSecrets(paths, cipher);
        const before = await fs.readFile(paths.secrets);
        await put(file(paths), 'x');
        await assert.rejects(loadOrCreateSecrets(paths, lost), { code: 'secrets_undecryptable' });
        assert.deepEqual(await fs.readFile(paths.secrets), before);
        assert.deepEqual(await aside(paths), []);
      }));
  }

  /** Each gives `secrets_damaged`. */
  const damaged = (): Buffer[] => [
    Buffer.alloc(0),
    Buffer.from('not sealed at all'),
    Buffer.concat([Buffer.from('enc:'), cipher.encryptString('{"version":1')]),
  ];

  test('sets a damaged file aside when there is no instance', () =>
    within(async (paths) => {
      await fs.mkdir(paths.instance, { recursive: true });
      for (const content of damaged()) {
        await fs.writeFile(paths.secrets, content);
        const made = await loadOrCreateSecrets(paths, cipher);
        assert.deepEqual(await readSecrets(paths, cipher), made);
      }
      const kept = await Promise.all((await aside(paths)).map((file) => fs.readFile(file)));
      assert.equal(kept.length, 3);
      for (const content of damaged().slice(0, 2)) assert.ok(kept.some((file) => file.equals(content)));
    }));

  for (const [what, file] of [
    ['host.json', (p: HostPaths) => p.hostJson],
    ['a database', (p: HostPaths) => path.join(p.pgdata, 'PG_VERSION')],
    ['stored files', (p: HostPaths) => path.join(p.blobs, 'ab')],
  ] as const) {
    test(`keeps a damaged file where it is when there is ${what}`, () =>
      within(async (paths) => {
        await put(file(paths), 'x');
        for (const content of damaged()) {
          await put(paths.secrets, content);
          await assert.rejects(loadOrCreateSecrets(paths, cipher), { code: 'secrets_damaged' });
          assert.deepEqual(await fs.readFile(paths.secrets), content);
        }
        assert.deepEqual(await aside(paths), []);
      }));
  }

  test('keeps a newer file, or one it cannot read or open, also without an instance', () =>
    within(async (paths) => {
      const newer = Buffer.concat([Buffer.from('enc:'), cipher.encryptString('{"version":2}')]);
      await put(paths.secrets, newer);
      await assert.rejects(loadOrCreateSecrets(paths, cipher), { code: 'secrets_unknown_version' });
      await assert.rejects(loadOrCreateSecrets(paths, unavailable), { code: 'encryption_unavailable' });
      assert.deepEqual(await fs.readFile(paths.secrets), newer);
      assert.deepEqual(await aside(paths), []);
      // A folder where the file belongs cannot be read.
      await fs.rm(paths.secrets);
      await fs.mkdir(paths.secrets);
      await assert.rejects(loadOrCreateSecrets(paths, cipher), { code: 'secrets_unreadable' });
      assert.ok((await fs.stat(paths.secrets)).isDirectory());
    }));

  test('keeps it where it is when it cannot tell, or cannot make new ones', () =>
    within(async (paths) => {
      await loadOrCreateSecrets(paths, cipher);
      const before = await fs.readFile(paths.secrets);
      const failing: SecretCipher = { ...lost, encryptString: () => { throw new Error('no'); } };
      await assert.rejects(loadOrCreateSecrets(paths, failing), { code: 'encryption_unavailable' });
      const lstat = fs.lstat;
      const spy = mock.method(fs, 'lstat', async (...args: Parameters<typeof fs.lstat>) => {
        if (String(args[0]) === paths.hostJson) throw Object.assign(new Error('no'), { code: 'EACCES' });
        return lstat(...args);
      });
      try {
        await assert.rejects(loadOrCreateSecrets(paths, lost), { code: 'instance_unreadable' });
      } finally {
        spy.mock.restore();
      }
      assert.deepEqual(await fs.readFile(paths.secrets), before);
      assert.deepEqual(await aside(paths), []);
    }));

  test('survives a setup that stopped at any step', () =>
    within(async (paths) => {
      // Stopped while writing the file: only the temporary one is there, and setup starts over.
      await put(path.join(paths.instance, '.secrets.bin.0123.tmp'), 'half');
      await fs.mkdir(paths.pgdata);
      await fs.mkdir(paths.blobs);
      const secrets = await loadOrCreateSecrets(paths, cipher);
      // Stopped during initdb, which works in staging.
      await put(path.join(paths.staging, 'pgdata-new', 'PG_VERSION'), '17');
      assert.deepEqual(await loadOrCreateSecrets(paths, cipher), secrets);
      // Stopped after initdb, before host.json.
      await put(path.join(paths.pgdata, 'PG_VERSION'), '17');
      assert.deepEqual(await loadOrCreateSecrets(paths, cipher), secrets);
    }));
});

describe('writing to disk', () => {
  test('host.json and secrets.bin are flushed before the rename, other files as before', () =>
    within(async (paths) => {
      const flushed: [string, unknown][] = [];
      const write = fs.writeFile;
      const spy = mock.method(fs, 'writeFile', (...args: Parameters<typeof fs.writeFile>) => {
        const name = path.basename(String(args[0])).replace(/^\.(.*)\.[0-9a-f]{12}\.tmp$/, '$1');
        flushed.push([name, (args[2] as { flush?: boolean }).flush]);
        return write(...args);
      });
      try {
        await loadOrCreateSecrets(paths, cipher);
        await writeHostConfig(paths, config);
        await writeAtomic(path.join(paths.instance, 'other'), 'x');
      } finally {
        spy.mock.restore();
      }
      assert.deepEqual(flushed, [['secrets.bin', true], ['host.json', true], ['other', false]]);
    }));

  test('secrets.bin and host.json are for this user only', { skip: process.platform === 'win32' && 'no file modes' }, () =>
    within(async (paths) => {
      await loadOrCreateSecrets(paths, cipher);
      await writeHostConfig(paths, config);
      for (const file of [paths.secrets, paths.hostJson]) assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    }));
});

describe('whether there is an instance', () => {
  test('a link or a file where a folder belongs counts, and secrets are not made anew', () =>
    within(async (paths) => {
      assert.equal(await instanceExists(paths), false);
      await fs.mkdir(paths.instance, { recursive: true });
      for (const folder of [paths.pgdata, paths.blobs]) {
        // As a junction to a drive that is not there.
        await fs.symlink(path.join(paths.root, 'gone'), folder, 'junction');
        assert.equal(await instanceExists(paths), true);
        await assert.rejects(loadOrCreateSecrets(paths, cipher), { code: 'secrets_missing' });
        await fs.unlink(folder);
        await fs.writeFile(folder, '');
        assert.equal(await instanceExists(paths), true);
        await fs.rm(folder);
      }
    }));
});

describe('the instance lock', () => {
  test('is held once, until it is released', () =>
    within(async (paths) => {
      const lock = await acquireInstanceLock(paths);
      await assert.rejects(acquireInstanceLock(paths), { code: 'instance_locked' });
      // Another spelling of the same folder.
      const other = { ...paths, instance: path.join(paths.instance, '..', 'instance') };
      await assert.rejects(acquireInstanceLock(process.platform === 'win32' ? { ...paths, instance: paths.instance.toUpperCase() } : other), {
        code: 'instance_locked',
      });
      await lock.release();
      await (await acquireInstanceLock(paths)).release();
    }));

  test('is one per instance folder', () =>
    within(async (paths) => {
      const first = await acquireInstanceLock(paths);
      const second = await acquireInstanceLock({ ...paths, instance: path.join(paths.root, 'another') });
      await first.release();
      await second.release();
    }));

  test('keeps out another process, and is free again when that process is killed', () =>
    within(async (paths) => {
      const loader = new URL('../../test/resolve-ts.mjs', import.meta.url).href;
      const source = `
        import { acquireInstanceLock } from ${JSON.stringify(new URL('./config.ts', import.meta.url).href)};
        await acquireInstanceLock({ instance: process.argv[1] });
        console.log('held');
        setInterval(() => {}, 1000);`;
      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--no-warnings', '--import', loader, '--input-type=module', '-e', source, paths.instance],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const ended = new Promise((resolve) => child.on('exit', resolve));
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout.once('data', () => resolve());
          child.once('exit', (code) => reject(new Error(`ended with ${code}`)));
        });
        await assert.rejects(acquireInstanceLock(paths), { code: 'instance_locked' });
      } finally {
        child.kill('SIGKILL');
        await ended;
      }
      await (await acquireInstanceLock(paths)).release();
    }));
});

test('who may create projects: only the host unless host.json says everyone', () => {
  const { projectCreation: _, ...before } = config;
  // Written before there was such a choice.
  assert.equal(parseHostConfig(JSON.stringify(before)).projectCreation, 'admins');
  assert.equal(parseHostConfig(JSON.stringify({ ...config, projectCreation: 'everyone' })).projectCreation, 'everyone');
  for (const projectCreation of ['Everyone', 'nobody', true, null]) {
    assert.throws(() => parseHostConfig(JSON.stringify({ ...config, projectCreation })), { code: 'config_damaged' }, String(projectCreation));
  }
});
