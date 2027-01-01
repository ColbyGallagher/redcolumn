import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FakeHost, SECRETS } from '../../test/fake-host';
import { spkiPin } from './certificate';
import { ComponentError } from './component';
import { HostError, type HostConfig } from './config';
import { HostController, type HostAccess, type HostHooks, type HostPhase, type HostState } from './controller';

const INPUT = { displayName: 'Studio PC', name: 'Sam Example', email: 'sam@example.com', password: 'a long password' };

function host(hooks: Partial<HostHooks> = {}) {
  const world = new FakeHost();
  const logged: string[] = [];
  const open = () => {
    const controller = new HostController(world.parts, { beforeMigrate: async () => {}, log: (event, code) => logged.push(`${event} ${code ?? ''}`), ...hooks });
    const phases: HostPhase[] = [];
    controller.onChange((state) => phases.at(-1) !== state.phase && phases.push(state.phase));
    return { controller, phases };
  };
  return { world, logged, open, ...open() };
}

/** A host that has been set up and started. */
async function running(hooks: Partial<HostHooks> = {}) {
  const h = host(hooks);
  await h.controller.setUp(INPUT);
  await h.controller.start();
  await h.world.clock.settle();
  h.phases.length = 0;
  h.world.log.length = 0;
  return h;
}

/** The app ends: its server and its lock go with it, PostgreSQL stays. */
function killApp(world: FakeHost) {
  for (const server of world.servers) server.alive = false;
  world.lockHeld = false;
}

async function until(world: FakeHost, done: () => boolean) {
  for (let i = 0; !done(); i++) {
    assert.ok(i < 100, `never happened: ${world.log.join()}`);
    await world.clock.settle();
  }
}

const failure = (state: HostState) => state.failure?.code;

describe('first setup', () => {
  test('goes from not-set-up to stopped and leaves nothing running', async () => {
    const { world, controller, phases } = host();
    assert.equal((await controller.initialize()).phase, 'not-set-up');
    assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
    assert.deepEqual(phases, ['not-set-up', 'setting-up', 'downloading', 'setting-up', 'stopped']);
    assert.equal(world.processes, 0);
    assert.equal(world.lockHeld, false);
    assert.equal(world.account, INPUT.email);
    assert.equal(world.config!.port, 47321);
    assert.equal(world.config!.postgres.port, 5001);
    assert.match(world.config!.hostId, /^[\w-]{43}$/);
    // The lock comes before anything is installed, and host.json after everything.
    const order = world.log.filter((s) => ['lock', 'install', 'init', 'admin.createAdmin', 'writeConfig'].includes(s));
    assert.deepEqual(order, ['lock', 'install', 'init', 'admin.createAdmin', 'writeConfig']);
    assert.equal(world.servers.length, 0, 'the server does not run before host.json');
  });

  test('takes the first free server port, or says there is none', async () => {
    const { world, controller } = host();
    for (let port = 47321; port < 47342; port++) world.busyPorts.add(port);
    assert.equal(failure(await controller.setUp(INPUT)), 'no_free_port');
    assert.equal(world.config, null);
    world.busyPorts.delete(47323);
    assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
    assert.equal(world.config!.port, 47323);
  });

  const steps = ['lock', 'checkFolders', 'beginSetup', 'loadOrCreateSecrets', 'install', 'init', 'postgres.start', 'admin.createAdmin', 'writeConfig'];
  for (const step of steps) {
    test(`a failure at ${step} leaves no process, and setup can be run again`, async () => {
      const { world, controller } = host();
      world.failing(step, new HostError('files_failed'));
      const failed = await controller.setUp(INPUT);
      assert.equal(failed.phase, 'failed');
      assert.equal(world.config, null);
      assert.equal(world.processes, 0);
      assert.equal(world.lockHeld, false);
      assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
      assert.equal((await controller.start()).phase, 'running');
    });

    test(`the app ending at ${step} is made good by the next one`, async () => {
      const { world, controller, open } = host();
      world.holding(step);
      void controller.setUp(INPUT);
      await until(world, () => world.log.includes(step));
      killApp(world);
      const next = open().controller;
      assert.equal((await next.initialize()).phase, 'not-set-up');
      assert.equal((await next.setUp(INPUT)).phase, 'stopped');
      assert.equal((await next.start()).phase, 'running');
      assert.equal(world.account, INPUT.email);
    });

    test(`stop during ${step} calls setup off, and quitting does too`, async () => {
      for (const end of ['stop', 'shutdown'] as const) {
        const { world, controller } = host();
        const release = world.holding(step);
        const setup = controller.setUp(INPUT);
        await until(world, () => world.log.includes(step));
        const stopped = controller[end]();
        // Steps that cannot be interrupted are waited for.
        release();
        // host.json written means set up, whatever came a moment later.
        assert.equal((await stopped).phase, step === 'writeConfig' ? 'stopped' : 'not-set-up');
        await setup;
        assert.equal(world.processes, 0);
        assert.equal(world.lockHeld, false);
      }
    });
  }

  test('a later try with a corrected address takes over the account of the first', async () => {
    const { world, controller } = host();
    world.failing('writeConfig', new HostError('config_write_failed'));
    await controller.setUp(INPUT);
    const state = await controller.setUp({ ...INPUT, email: 'sam.example@example.com' });
    assert.deepEqual(state, { phase: 'stopped' });
    assert.equal(world.account, 'sam.example@example.com');
  });

  test('is refused for a host that exists, and for bad input', async () => {
    const { world, controller } = await running();
    await assert.rejects(controller.setUp(INPUT), { code: 'already_set_up' });
    await controller.stop();
    await assert.rejects(controller.setUp(INPUT), { code: 'already_set_up' });
    const fresh = host();
    for (const bad of [{ password: 'short' }, { email: 'sam' }, { name: ' ' }, { displayName: '' }]) {
      await assert.rejects(fresh.controller.setUp({ ...INPUT, ...bad }), { code: 'invalid_input' });
    }
    // Without initialize(), host.json is what decides.
    const later = new HostController(world.parts, { beforeMigrate: async () => {} });
    await assert.rejects(later.setUp(INPUT), { code: 'already_set_up' });
    assert.equal(later.state().phase, 'stopped');
  });

  test('a second setup while one runs is refused, and so is start', async () => {
    const { world, controller } = host();
    const release = world.holding('install');
    const setup = controller.setUp(INPUT);
    await assert.rejects(controller.setUp(INPUT), { code: 'busy' });
    await assert.rejects(controller.start(), { code: 'busy' });
    release();
    await setup;
  });
});

describe('starting and stopping', () => {
  test('runs with the settings of the plan, and stops the server before PostgreSQL', async () => {
    const { world, controller, logged } = await running();
    assert.deepEqual(controller.state(), { phase: 'running', port: 47321, people: 0, connections: 0 });
    assert.deepEqual(world.server.settings, {
      DATABASE_URL: `postgres://redcolumn:${SECRETS.postgresPassword}@127.0.0.1:5001/redcolumn`,
      HOST: '127.0.0.1',
      PORT: '47321',
      BLOB_DIR: '/host/blobs',
      COOKIE_SECURE: 'true',
      TRUST_PROXY: 'false',
      TOTP_ENCRYPTION_KEY: SECRETS.totpEncryptionKey,
      PUBLIC_ORIGIN: 'https://studio-pc:47321',
      AUTO_MIGRATE: 'false',
      DESKTOP_DIRECT_AUTH: 'true',
    });
    assert.equal(spkiPin(world.server.tls.cert), world.config!.hostId);
    assert.equal((await controller.stop()).phase, 'stopped');
    assert.deepEqual(world.log.filter((s) => s.endsWith('.stop')), ['server.stop', 'postgres.stop']);
    assert.equal(world.processes, 0);
    assert.equal(world.lockHeld, false);
    assert.equal((await controller.stop()).phase, 'stopped');
    for (const secret of Object.values(SECRETS)) assert.ok(!logged.join().includes(secret.slice(0, 30)));
  });

  test('listens on the network only once allowed', async () => {
    const h = host();
    h.world.listen = true;
    await h.controller.setUp(INPUT);
    await h.controller.start();
    assert.equal(h.world.server.settings.HOST, '0.0.0.0');
  });

  test('tells the server who it is only where other computers can reach it', async () => {
    const h = host();
    await h.controller.setUp(INPUT);
    await h.controller.start();
    await h.world.clock.advance(60_000);
    assert.equal(h.world.server.identity, undefined);
    assert.deepEqual(h.world.server.identities, []);
    await h.controller.stop();

    h.world.listen = true;
    await h.controller.start();
    const expected = { id: h.world.config!.hostId, name: 'Studio PC', addresses: ['studio-pc:47321', '192.168.1.20:47321'] };
    assert.deepEqual(h.world.server.identity, expected);
    // Sent again although the certificate still covers everything, so the order kept is the order now.
    h.world.candidates = ['192.168.1.20', 'studio-pc'];
    const cert = h.world.server.tls.cert;
    await h.world.clock.advance(60_000);
    assert.equal(h.world.server.tls.cert, cert);
    assert.deepEqual(h.world.server.identities.at(-1), { ...expected, addresses: ['192.168.1.20:47321', 'studio-pc:47321'] });
  });

  test('says whether other computers are told where it is', async () => {
    const h = host();
    await h.controller.setUp(INPUT);
    await h.controller.start();
    assert.equal(h.controller.reachable(), false);
    await h.controller.stop();
    h.world.listen = true;
    await h.controller.start();
    assert.equal(h.controller.reachable(), true);
    await h.controller.stop();
    assert.equal(h.controller.reachable(), false);
  });

  test('gives the addresses a test asks for while it still listens on this computer only', async () => {
    const h = host();
    h.world.reachable = true;
    await h.controller.setUp(INPUT);
    await h.controller.start();
    assert.equal(h.world.server.settings.HOST, '127.0.0.1');
    assert.deepEqual(h.world.server.identity?.addresses, ['studio-pc:47321', '192.168.1.20:47321']);
  });

  test('says nothing to a server that was stopped while the addresses were looked up', async () => {
    const h = host();
    h.world.listen = true;
    await h.controller.setUp(INPUT);
    await h.controller.start();
    const server = h.world.server;
    const network = h.world.parts.network;
    let answer!: () => void;
    h.world.parts.network = () => new Promise((resolve) => (answer = () => resolve(network())));
    const refreshed = h.controller.refreshAddresses();
    await h.controller.stop();
    answer();
    await refreshed;
    assert.deepEqual(server.identities, []);
  });

  test('two starts are one, two stops are one, and start during stop is refused', async () => {
    const { world, controller } = host();
    await controller.setUp(INPUT);
    const first = controller.start();
    const second = controller.start();
    assert.equal((await first).phase, 'running');
    assert.equal((await second).phase, 'running');
    assert.equal(world.servers.length, 1);
    const stops = [controller.stop(), controller.stop()];
    await assert.rejects(controller.start(), { code: 'busy' });
    for (const state of await Promise.all(stops)) assert.equal(state.phase, 'stopped');
  });

  test('cannot start what is not set up', async () => {
    const { controller } = host();
    await assert.rejects(controller.start(), { code: 'not_set_up' });
    await assert.rejects(controller.retry(), { code: 'not_set_up' });
  });

  for (const step of ['lock', 'readSecrets', 'install', 'postgres.start', 'startServer', 'probe']) {
    test(`stop during ${step} ends stopped with no process, and so does quitting`, async () => {
      for (const end of ['stop', 'shutdown'] as const) {
        const { world, controller } = host();
        await controller.setUp(INPUT);
        const release = world.holding(step);
        world.log.length = 0;
        const start = controller.start();
        await until(world, () => world.log.includes(step));
        const stopped = controller[end]();
        release();
        assert.equal((await stopped).phase, 'stopped');
        await start;
        assert.equal(world.processes, 0);
        assert.equal(world.lockHeld, false);
      }
    });
  }

  test('quitting stops everything and refuses what comes after', async () => {
    const { world, controller } = await running();
    assert.equal((await controller.shutdown()).phase, 'stopped');
    assert.equal(world.processes, 0);
    await assert.rejects(controller.start(), { code: 'shut_down' });
    await assert.rejects(controller.stop(), { code: 'shut_down' });
    await assert.rejects(controller.setUp(INPUT), { code: 'shut_down' });
  });

  test('stop ends a PostgreSQL that an app that was killed left behind', async () => {
    const { world, open } = await running();
    killApp(world);
    const next = open().controller;
    await next.initialize();
    assert.equal(world.postgresRunning, true);
    assert.equal((await next.shutdown()).phase, 'stopped');
    assert.equal(world.processes, 0);
    assert.equal(world.lockHeld, false);
  });

  test('also when the app was killed during setup', async () => {
    const { world, controller, open } = host();
    world.holding('admin.createAdmin');
    void controller.setUp(INPUT);
    await until(world, () => world.log.includes('admin.createAdmin'));
    killApp(world);
    await open().controller.shutdown();
    assert.equal(world.processes, 0);
  });

  const failures: [string, unknown, string][] = [
    ['lock', new HostError('instance_locked'), 'instance_locked'],
    ['readSecrets', new HostError('secrets_undecryptable'), 'secrets_undecryptable'],
    ['install', new ComponentError('disk_full'), 'disk_full'],
    ['postgres.start', new HostError('server_unproven'), 'server_unproven'],
    ['startServer', new Error('secret text'), 'unexpected'],
    ['probe', new Error('no'), 'server_unreachable'],
  ];
  for (const [step, error, code] of failures) {
    test(`a start that fails at ${step} ends failed with ${code}, and Try again checks in full`, async () => {
      const { world, controller, logged } = host();
      await controller.setUp(INPUT);
      world.failing(step, error);
      const state = await controller.start();
      // Trying again cannot bring back a key that will not open.
      assert.deepEqual(state, { phase: 'failed', failure: { code, canRetry: code !== 'secrets_undecryptable' } });
      assert.equal(world.processes, 0);
      assert.equal(world.lockHeld, false);
      assert.ok(!logged.join().includes('secret text'));
      world.log.length = 0;
      assert.equal((await controller.retry()).phase, 'running');
      assert.ok(world.log.includes('install.full'));
    });
  }

  for (const code of ['config_damaged', 'secrets_missing', 'secrets_damaged', 'secrets_undecryptable', 'version_mismatch', 'not_our_database', 'not_initialized', 'identity_mismatch', 'path_too_long'] as const) {
    test(`${code} offers no Try again, which could not help`, async () => {
      const { world, controller } = host();
      await controller.setUp(INPUT);
      world.failing('readSecrets', code === 'path_too_long' ? new ComponentError(code) : new HostError(code as never));
      assert.deepEqual((await controller.start()).failure, { code, canRetry: false });
    });
  }

  test('a database that cannot be backed up before an update offers no Try again', async () => {
    const { world, controller } = host({
      beforeMigrate: async () => {
        throw new Error('no backup');
      },
    });
    await controller.setUp(INPUT);
    world.behaviours = [{ kind: 'migrations-pending', count: 1 }];
    assert.deepEqual((await controller.start()).failure, { code: 'update_backup_failed', canRetry: true });
  });

  test('a computer name longer than 64 characters, or with something unseen in it, is refused', async () => {
    const { controller } = host();
    for (const displayName of ['x'.repeat(65), 'Studio\u200bPC', 'Studio\tPC']) {
      await assert.rejects(controller.setUp({ ...INPUT, displayName }), { code: 'invalid_input' });
    }
  });

  const ends = [
    [{ kind: 'failed', code: 'port_in_use' }, 'server_port_in_use', true],
    [{ kind: 'failed', code: 'database_sign_in_refused' }, 'database_sign_in_refused', true],
    [{ kind: 'failed', code: 'newer_database' }, 'newer_database', false],
    [{ kind: 'exited' }, 'server_exited', true],
  ] as const;
  for (const [end, code, canRetry] of ends) {
    test(`a server that says ${code} ends the start`, async () => {
      const { world, controller } = host();
      await controller.setUp(INPUT);
      world.behaviours = [end];
      assert.deepEqual((await controller.start()).failure, { code, canRetry });
      assert.equal(world.processes, 0);
    });
  }

  test('gives a silent server two minutes', async () => {
    const { world, controller } = host();
    await controller.setUp(INPUT);
    world.behaviours = ['hang'];
    const start = controller.start();
    await world.clock.advance(119_000);
    assert.equal(controller.state().phase, 'starting');
    await world.clock.advance(1000);
    assert.equal(failure(await start), 'server_timeout');
    assert.equal(world.processes, 0);
  });

  test('moves the database to another port when its own is taken', async () => {
    const { world, controller } = await running();
    await controller.stop();
    world.databasePortTaken = true;
    assert.equal((await controller.start()).phase, 'running');
    assert.equal(world.database!.port, 5002);
    assert.equal(world.config!.postgres.port, 5002);
    assert.match(world.server.settings.DATABASE_URL!, /:5002\//);
    assert.equal(world.config!.port, 47321, 'the port in invite links never moves');
  });

  test('refuses the secrets of another workspace', async () => {
    const { world, controller } = await running();
    await controller.stop();
    world.config!.hostId = 'x'.repeat(43);
    assert.equal(failure(await controller.start()), 'identity_mismatch');
    assert.equal(world.processes, 0);
  });

  test('a damaged host.json is failed, not not-set-up', async () => {
    const { world, controller } = host();
    world.failing('readConfig', new HostError('config_unknown_version'));
    assert.deepEqual((await controller.initialize()).failure, { code: 'config_unknown_version', canRetry: false });
  });

  test('a PostgreSQL that will not stop keeps the lock and says so', async () => {
    const { world, controller } = await running();
    world.failing('postgres.stop', new HostError('stop_failed'));
    assert.equal(failure(await controller.stop()), 'stop_failed');
    assert.equal(world.lockHeld, true);
    assert.equal((await controller.stop()).phase, 'stopped');
    assert.equal(world.lockHeld, false);
  });
});

describe('a restore cut off in its switch', () => {
  /** Between the two moves there is no live workspace. */
  async function cutOff() {
    const h = await running();
    await h.controller.stop();
    const config = h.world.config!;
    h.world.config = null;
    h.world.database = { port: 5001 };
    h.world.restoring = { canFinish: false, config };
    h.world.log.length = 0;
    return { ...h, config, ...h.open() };
  }

  test('is never shown as not set up', async () => {
    const { controller } = await cutOff();
    const state = await controller.initialize();
    assert.equal(state.phase, 'failed');
    assert.deepEqual(state.failure, { code: 'restore_unfinished', canRetry: true });
  });

  for (const action of ['setUp', 'start', 'retry'] as const) {
    test(`${action} is refused while it cannot be finished, and changes nothing`, async () => {
      const { world, controller } = await cutOff();
      await controller.initialize();
      const state = action === 'setUp' ? await controller.setUp(INPUT) : await controller[action]();
      assert.equal(failure(state), 'restore_unfinished');
      assert.ok(!world.log.includes('beginSetup') && !world.log.includes('startServer'));
      assert.equal(world.config, null);
      assert.equal(world.lockHeld, false);
    });
  }

  for (const action of ['start', 'retry'] as const) {
    test(`${action} finishes it and hosts the result`, async () => {
      const { world, controller } = await cutOff();
      await controller.initialize();
      world.restoring!.canFinish = true;
      assert.equal((await controller[action]()).phase, 'running');
    });
  }

  test('setUp finishes it and finds a host there already', async () => {
    const { world, controller } = await cutOff();
    await controller.initialize();
    world.restoring!.canFinish = true;
    await assert.rejects(controller.setUp(INPUT), { code: 'already_set_up' });
    assert.equal(controller.state().phase, 'stopped');
  });

  test('can be finished on its own, leaving hosting stopped', async () => {
    const { world, controller } = await cutOff();
    await controller.initialize();
    assert.equal(failure(await controller.finishRestore()), 'restore_unfinished');
    world.restoring!.canFinish = true;
    assert.equal((await controller.finishRestore()).phase, 'stopped');
    assert.equal(world.lockHeld, false);
  });
});

describe('a removal cut off', () => {
  async function cutOff() {
    const h = await running();
    await h.controller.stop();
    h.world.removing = { canFinish: false };
    h.world.log.length = 0;
    return { ...h, ...h.open() };
  }

  test('is a failure that can be tried again, and hosts and changes nothing', async () => {
    const { world, controller } = await cutOff();
    assert.deepEqual((await controller.initialize()).failure, { code: 'removal_unfinished', canRetry: true });
    assert.equal(failure(await controller.start()), 'removal_unfinished');
    assert.equal(failure(await controller.setUp(INPUT)), 'removal_unfinished');
    assert.ok(!world.log.includes('beginSetup') && !world.log.includes('startServer'));
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'busy' });
    assert.equal(world.lockHeld, false);
  });

  test('once it can be finished, leaves nothing set up', async () => {
    const { world, controller } = await cutOff();
    await controller.initialize();
    world.removing!.canFinish = true;
    assert.equal((await controller.finishRestore()).phase, 'not-set-up');
    assert.equal(world.lockHeld, false);
  });
});

describe('a lost host.json', () => {
  for (const files of [false, true]) {
    test(`never sets up again over a finished host, ${files ? 'with' : 'without'} stored files`, async () => {
      const { world, controller, open } = host();
      await controller.setUp(INPUT);
      assert.equal(world.record, false, 'the record goes once host.json is written');
      world.config = null;
      world.files = files;
      world.log.length = 0;
      const next = open().controller;
      for (const state of [await next.initialize(), await next.setUp({ ...INPUT, email: 'other@example.com' }), await next.start(), await next.stop()]) {
        assert.deepEqual(state.failure, { code: 'instance_exists', canRetry: false });
      }
      // A controller that was not initialized says the same.
      assert.equal(failure(await open().controller.start()), 'instance_exists');
      assert.equal(failure(await open().controller.stop()), 'instance_exists');
      for (const step of ['beginSetup', 'loadOrCreateSecrets', 'init', 'admin.createAdmin', 'writeConfig', 'startServer']) {
        assert.ok(!world.log.includes(step), step);
      }
      assert.equal(world.account, INPUT.email);
      assert.equal(world.processes, 0);
      assert.equal(world.lockHeld, false);
    });
  }

  test('a record left by a crash after host.json was written goes before the server starts', async () => {
    const { world, controller, open } = host();
    world.holding('endSetup');
    void controller.setUp(INPUT);
    await until(world, () => world.log.includes('endSetup'));
    killApp(world);
    assert.ok(world.config && world.record);
    const next = open().controller;
    assert.equal((await next.initialize()).phase, 'stopped');
    world.log.length = 0;
    assert.equal((await next.start()).phase, 'running');
    assert.equal(world.record, false);
    assert.ok(world.log.indexOf('endSetup') < world.log.indexOf('startServer'));
  });

  test('the server does not start while the record cannot be deleted', async () => {
    const { world, controller } = host();
    world.failing('endSetup', new HostError('config_write_failed'), 2);
    assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
    assert.equal(failure(await controller.start()), 'config_write_failed');
    assert.equal(world.servers.length, 0);
    assert.equal(world.processes, 0);
    assert.equal((await controller.start()).phase, 'running');
    assert.equal(world.record, false);
  });
});

describe('stopping with a damaged package', () => {
  const bin = (build: string) => path.join(`/postgres/${build}`, 'bin');

  /** The app ended and left PostgreSQL; the package of this build then fails its check. */
  async function leftover(change: (world: FakeHost) => void = () => {}) {
    const h = await running();
    killApp(h.world);
    h.world.damaged = true;
    h.world.binDirs.length = 0;
    change(h.world);
    return { ...h, next: h.open().controller };
  }

  for (const end of ['stop', 'shutdown'] as const) {
    test(`${end} uses the pg_ctl of the build host.json names`, async () => {
      const { world, next } = await leftover((w) => (w.config!.postgres.build = '17.11-1'));
      assert.equal((await next[end]()).phase, 'stopped');
      assert.equal(world.postgresRunning, false);
      assert.deepEqual(world.binDirs, [bin('17.11-1')]);
      assert.equal(world.lockHeld, false);
    });
  }

  test("tries the current build's next", async () => {
    const { world, next } = await leftover((w) => {
      w.config!.postgres.build = '17.11-1';
      w.brokenBins = [bin('17.11-1')];
    });
    assert.equal((await next.stop()).phase, 'stopped');
    assert.equal(world.postgresRunning, false);
    assert.deepEqual(world.binDirs, [bin('17.11-1'), bin('17.12-1')]);
  });

  test('says failed, not stopped, while the process is alive', async () => {
    const { world, next } = await leftover((w) => (w.brokenBins = [bin('17.12-1')]));
    assert.equal(failure(await next.stop()), 'status_failed');
    assert.equal(world.postgresRunning, true);
    assert.equal(failure(await next.shutdown()), 'status_failed');
  });

  test('says stopped when no process has the number', async () => {
    const { world, next } = await leftover((w) => {
      w.brokenBins = [bin('17.12-1')];
      w.postgresRunning = false;
    });
    assert.equal((await next.stop()).phase, 'stopped');
    assert.equal(world.lockHeld, false);
  });
});

describe('whether PostgreSQL may still be running', () => {
  /** The app ended, pg_ctl is gone, and another process has PostgreSQL's old number. */
  for (const [check, phase] of [['no', 'stopped'], ['unknown', 'failed'], ['yes', 'failed']] as const) {
    test(`a leftover number that is checked as ${check} is ${phase}`, async () => {
      const { world, open } = await running();
      killApp(world);
      world.damaged = true;
      world.brokenBins = [path.join('/postgres/17.12-1', 'bin')];
      world.postgresRunning = false;
      world.stranger = check;
      assert.equal((await open().controller.stop()).phase, phase);
    });
  }

  test('a pg_ctl that has gone does not fail a stop when nothing runs', async () => {
    const { world, controller } = await running();
    world.brokenBins = ['/pg/bin'];
    world.postgresRunning = false;
    assert.equal((await controller.stop()).phase, 'stopped');
    assert.equal(world.lockHeld, false);
  });

  test('a pg_ctl that has gone fails the stop while PostgreSQL runs', async () => {
    const { world, controller } = await running();
    world.brokenBins = ['/pg/bin'];
    assert.equal(failure(await controller.stop()), 'status_failed');
    assert.equal(world.lockHeld, true);
  });

  test('a postmaster.pid that cannot be read counts as running', async () => {
    const { world, controller } = await running();
    world.brokenBins = ['/pg/bin'];
    world.postgresRunning = false;
    world.failing('postmasterPid', new HostError('files_failed'));
    assert.equal(failure(await controller.stop()), 'status_failed');
  });
});

describe('what quitting reports', () => {
  test('nothing left after a clean stop', async () => {
    const { controller } = await running();
    assert.deepEqual(await controller.shutdown(), { phase: 'stopped', mayStillRun: false });
  });

  test('a PostgreSQL that would not stop', async () => {
    const { world, controller } = await running();
    world.failing('postgres.stop', new HostError('stop_failed'));
    assert.equal((await controller.shutdown()).mayStillRun, true);
  });

  test('not the PostgreSQL of another copy of the app', async () => {
    const { world, open } = await running();
    const other = open().controller;
    const state = await other.shutdown();
    assert.equal(failure(state), 'instance_locked');
    assert.equal(state.mayStillRun, false);
    assert.equal(world.postgresRunning, true);
  });

  test('not files that are wrong while nothing runs', async () => {
    for (const damage of ['lost', 'damaged'] as const) {
      const { world, controller } = host();
      await controller.setUp(INPUT);
      if (damage === 'lost') world.config = null;
      else world.failing('readConfig', new HostError('config_damaged'), 9);
      const state = await controller.shutdown();
      assert.equal(failure(state), damage === 'lost' ? 'instance_exists' : 'config_damaged');
      assert.equal(state.mayStillRun, false, damage);
    }
  });
});

describe('secrets lost before setup finished', () => {
  /** Setup made the database and failed, and secrets.bin went. */
  async function unfinished() {
    const h = host();
    h.world.failing('writeConfig', new HostError('config_write_failed'));
    await h.controller.setUp(INPUT);
    h.world.secrets = null;
    h.world.log.length = 0;
    return h;
  }

  test('puts the database aside and sets up anew, stopping a leftover PostgreSQL first', async () => {
    for (const leftover of [false, true]) {
      const { world, controller } = await unfinished();
      world.postgresRunning = leftover;
      assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
      assert.equal(world.setAside, 1);
      assert.ok(world.log.indexOf('postgres.stop') < world.log.indexOf('setAsideDatabase'));
      assert.equal(world.processes, 0);
      assert.equal((await controller.start()).phase, 'running');
    }
  });

  test('leaves the database where it is while PostgreSQL may still run', async () => {
    const { world, controller } = await unfinished();
    world.postgresRunning = true;
    world.failing('postgres.stop', new HostError('server_unproven'), 9);
    assert.equal(failure(await controller.setUp(INPUT)), 'server_unproven');
    assert.equal(world.setAside, 0);
    assert.ok(world.database);
  });

  test('goes ahead when the number belongs to another program', async () => {
    const { world, controller } = await unfinished();
    world.stranger = 'no';
    world.failing('postgres.stop', new HostError('server_unproven'));
    assert.equal((await controller.setUp(INPUT)).phase, 'stopped');
    assert.equal(world.setAside, 1);
  });

  test('never with stored files', async () => {
    const { world, controller } = await unfinished();
    world.files = true;
    assert.equal(failure(await controller.setUp(INPUT)), 'secrets_missing');
    assert.equal(world.setAside, 0);
  });
});

test('a setup another copy of the app finished while the lock was waited for is left alone', async () => {
  const { world, controller } = host();
  const release = world.holding('lock');
  const setup = controller.setUp(INPUT);
  await until(world, () => world.log.includes('lock'));
  const other = host();
  await other.controller.setUp(INPUT);
  Object.assign(world, { config: other.world.config, database: other.world.database, secrets: other.world.secrets });
  release();
  await assert.rejects(setup, { code: 'already_set_up' });
  assert.equal(controller.state().phase, 'stopped');
  assert.equal(world.lockHeld, false);
  assert.ok(!world.log.includes('beginSetup'));
});

test('a database already in use is reported as an instance that exists, with nothing to try again', async () => {
  const { world, controller } = host();
  world.accountInUse = true;
  assert.deepEqual((await controller.setUp(INPUT)).failure, { code: 'instance_exists', canRetry: false });
  assert.equal(world.config, null);
  assert.equal(world.processes, 0);
});

test('a late initialize() leaves newer state alone', async () => {
  for (const then of ['setUp', 'start'] as const) {
    const { world, controller } = host();
    if (then === 'start') await controller.setUp(INPUT);
    const release = world.holding('readConfig');
    const late = controller.initialize();
    await until(world, () => world.log.includes('readConfig'));
    if (then === 'setUp') await controller.setUp(INPUT);
    else await controller.start();
    release();
    const phase = then === 'setUp' ? 'stopped' : 'running';
    assert.equal((await late).phase, phase);
    assert.equal(controller.state().phase, phase);
  }
});

test('what is done to a running database may back up, verify and ask about migrations only', async () => {
  let seen: (HostAccess & { pending: number }) | undefined;
  const h = host({ beforeMigrate: async (access) => void (seen = access) });
  await h.controller.setUp(INPUT);
  h.world.behaviours = [{ kind: 'migrations-pending', count: 1 }];
  await h.controller.start();
  h.world.log.length = 0;
  for (const task of ['createAdmin', 'restore'] as const) {
    const result = await seen!.runAdmin({ task } as never, 1000);
    assert.deepEqual(result, { ok: false, error: { code: 'invalid_request' } });
  }
  for (const task of ['backup', 'verify', 'migrationStatus'] as const) {
    assert.equal((await seen!.runAdmin({ task } as never, 1000)).ok, true);
  }
  assert.deepEqual(h.world.log, ['admin.backup', 'admin.verify', 'admin.migrationStatus']);
});

describe('pending migrations', () => {
  const pending = { kind: 'migrations-pending', count: 3 } as const;

  test('are applied only after the hook has resolved, with the database running', async () => {
    let finish!: () => void;
    let seen: (HostAccess & { pending: number }) | undefined;
    const h = host({
      beforeMigrate: (access) => {
        seen = access;
        return new Promise((resolve) => (finish = resolve));
      },
    });
    await h.controller.setUp(INPUT);
    h.world.behaviours = [pending];
    const start = h.controller.start();
    await until(h.world, () => Boolean(seen));
    assert.equal(h.controller.state().phase, 'updating');
    assert.equal(h.world.postgresRunning, true);
    assert.equal(h.world.servers.length, 1);
    assert.equal(seen!.pending, 3);
    finish();
    assert.equal((await start).phase, 'running');
    assert.equal(h.world.server.settings.AUTO_MIGRATE, 'true');
  });

  test('make starting the server the step once the data is changed, still as an update', async () => {
    const h = host();
    await h.controller.setUp(INPUT);
    h.world.behaviours = [pending, 'hang'];
    const start = h.controller.start();
    await until(h.world, () => h.world.servers.length === 2);
    h.world.server.check();
    await until(h.world, () => h.controller.state().step === 'server');
    assert.equal(h.controller.state().phase, 'updating');
    h.world.server.end();
    assert.equal(failure(await start), 'server_exited');
  });

  test('leave the server that migrated knowing who it is', async () => {
    const h = host();
    h.world.listen = true;
    await h.controller.setUp(INPUT);
    h.world.behaviours = [pending];
    assert.equal((await h.controller.start()).phase, 'running');
    assert.equal(h.world.server.settings.AUTO_MIGRATE, 'true');
    assert.equal(h.world.server.identity?.id, h.world.config!.hostId);
  });

  test('are not applied when the hook fails', async () => {
    const h = host({ beforeMigrate: () => Promise.reject(new Error('no backup')) });
    await h.controller.setUp(INPUT);
    h.world.behaviours = [pending];
    assert.equal(failure(await h.controller.start()), 'update_backup_failed');
    assert.equal(h.world.servers.length, 1);
    assert.equal(h.world.processes, 0);
  });

  test('are not applied when stopped or quit while the hook runs', async () => {
    for (const end of ['stop', 'shutdown'] as const) {
      let finish!: () => void;
      let signal: AbortSignal | undefined;
      const h = host({ beforeMigrate: (access) => ((signal = access.signal), new Promise((resolve) => (finish = resolve))) });
      await h.controller.setUp(INPUT);
      h.world.behaviours = [pending];
      void h.controller.start();
      await until(h.world, () => Boolean(signal));
      const stopped = h.controller[end]();
      assert.equal(signal!.aborted, true);
      finish();
      assert.equal((await stopped).phase, 'stopped');
      assert.equal(h.world.servers.length, 1);
      assert.equal(h.world.processes, 0);
    }
  });
});

describe('a crash while running', () => {
  test('restarts after 1, 5 and 15 seconds, and gives up on the fourth within ten minutes', async () => {
    const { world, controller } = await running();
    for (const delay of [1000, 5000, 15_000]) {
      world.server.end();
      await world.clock.settle();
      assert.deepEqual(controller.state(), { phase: 'starting', step: 'waiting' });
      const before = world.servers.length;
      await world.clock.advance(delay - 1);
      assert.equal(world.servers.length, before);
      await world.clock.advance(1);
      await until(world, () => controller.state().phase === 'running');
      await world.clock.settle();
    }
    world.server.end();
    await until(world, () => controller.state().phase === 'failed');
    assert.equal(failure(controller.state()), 'server_exited');
    assert.equal(world.processes, 0);
    assert.equal(world.lockHeld, false);
    // By hand, it starts again with a new count.
    assert.equal((await controller.retry()).phase, 'running');
  });

  test('counts only the last ten minutes', async () => {
    const { world, controller } = await running();
    for (let i = 0; i < 5; i++) {
      world.server.end();
      await world.clock.advance(1000);
      await until(world, () => controller.state().phase === 'running');
      await world.clock.advance(11 * 60_000);
    }
    assert.equal(controller.state().phase, 'running');
  });

  test('a restart that keeps failing gives up the same way', async () => {
    const { world, controller } = await running();
    world.behaviours = [{ kind: 'exited' }, { kind: 'exited' }, { kind: 'failed', code: 'database' }];
    world.server.end();
    await world.clock.advance(21_000);
    await until(world, () => controller.state().phase === 'failed');
    assert.equal(failure(controller.state()), 'database');
    assert.equal(world.servers.length, 4);
    assert.equal(world.processes, 0);
  });

  test('does not try again what would only fail again', async () => {
    const { world, controller } = await running();
    world.server.end({ kind: 'failed', code: 'database_sign_in_refused' });
    await until(world, () => controller.state().phase === 'failed');
    assert.equal(world.servers.length, 1);
    assert.equal(world.processes, 0);
  });

  test('when PostgreSQL ends, the server is stopped at once and both are started again', async () => {
    const { world, controller } = await running();
    world.postgresRunning = false;
    await world.clock.advance(1000);
    assert.equal(world.servers[0]!.alive, false);
    assert.equal(controller.state().step, 'waiting');
    await world.clock.advance(1000);
    await until(world, () => controller.state().phase === 'running');
    assert.equal(world.postgresRunning, true);
    assert.ok(world.log.includes('install.full'), 'the package is read in full after a failure');
  });

  test('a server that lost its database restarts PostgreSQL too', async () => {
    const { world, controller } = await running();
    world.server.end({ kind: 'failed', code: 'database' });
    await world.clock.advance(1000);
    await until(world, () => controller.state().phase === 'running');
    assert.ok(world.log.indexOf('postgres.stop') < world.log.indexOf('postgres.start'));
  });

  test('that happens as soon as it is ready is not missed', async () => {
    const { world, controller } = host();
    await controller.setUp(INPUT);
    const release = world.holding('probe');
    const start = controller.start();
    await until(world, () => world.log.includes('probe'));
    world.server.end();
    release();
    await start;
    await world.clock.advance(1000);
    await until(world, () => world.servers.length === 2 && controller.state().phase === 'running');
  });

  for (const when of ['waiting', 'starting'] as const) {
    test(`stop or quit while ${when} to restart ends stopped`, async () => {
      for (const end of ['stop', 'shutdown'] as const) {
        const { world, controller } = await running();
        if (when === 'starting') world.behaviours = ['hang'];
        world.server.end();
        await world.clock.advance(when === 'starting' ? 1000 : 500);
        assert.equal((await controller[end]()).phase, 'stopped');
        await world.clock.advance(60_000);
        assert.equal(world.processes, 0);
        assert.equal(world.lockHeld, false);
      }
    });
  }

  test('start during a restart joins it', async () => {
    const { world, controller } = await running();
    world.server.end();
    await world.clock.settle();
    const joined = controller.start();
    await world.clock.advance(1000);
    assert.equal((await joined).phase, 'running');
    assert.equal(world.servers.length, 2);
  });
});

describe('while running', () => {
  test('counts the people connected', async () => {
    const { world, controller } = await running();
    world.server.people = { people: 3, connections: 4 };
    await world.clock.advance(5000);
    assert.equal(controller.state().people, 3);
    assert.equal(controller.state().connections, 4);
  });

  test('says that another device is connected, and stops saying so when it has gone', async () => {
    const { world, controller } = await running();
    await world.clock.advance(5000);
    assert.equal(controller.state().elsewhere, undefined);
    // The same numbers as before: only where one of them comes from has changed.
    world.server.people = { people: 0, connections: 0, elsewhere: true };
    await world.clock.advance(5000);
    assert.equal(controller.state().elsewhere, true);
    world.server.people = { people: 0, connections: 0 };
    await world.clock.advance(5000);
    assert.equal(controller.state().elsewhere, undefined);
  });

  test('reissues the certificate when an address changes or it nears its end, keeping the key', async () => {
    const { world } = await running();
    const first = world.server.tls.cert;
    await world.clock.advance(60_000);
    assert.equal(world.server.tls.cert, first);
    world.candidates = ['studio-pc', '10.0.0.7'];
    await world.clock.advance(60_000);
    const second = new X509Certificate(world.server.tls.cert);
    assert.match(second.subjectAltName!, /10\.0\.0\.7/);
    assert.equal(spkiPin(world.server.tls.cert), world.config!.hostId);
    const held = world.server.tls.cert;
    world.clock.time += 370 * 24 * 60 * 60_000;
    await world.clock.advance(60_000);
    assert.notEqual(world.server.tls.cert, held);
    assert.equal(world.servers.length, 1, 'without a restart');
  });

  test('backs up while still serving, one at a time', async () => {
    const { world, controller, phases } = await running();
    let finish!: (value: string) => void;
    let access: HostAccess | undefined;
    const backup = controller.backUp((a) => ((access = a), new Promise<string>((resolve) => (finish = resolve))));
    await until(world, () => Boolean(access));
    assert.equal(controller.state().phase, 'backing-up');
    assert.equal(world.server.alive, true);
    assert.equal(access!.secrets.backupKey, SECRETS.backupKey);
    await assert.rejects(controller.backUp(async () => 1), { code: 'busy' });
    assert.equal((await controller.start()).phase, 'backing-up');
    finish('done');
    assert.equal(await backup, 'done');
    assert.deepEqual(phases, ['backing-up', 'running']);
    await assert.rejects(controller.backUp(() => Promise.reject(new Error('full disk'))), /full disk/);
    assert.equal(controller.state().phase, 'running');
    await controller.stop();
    await assert.rejects(controller.backUp(async () => 1), { code: 'not_running' });
  });

  for (const event of ['stop', 'shutdown', 'server crash', 'database crash'] as const) {
    test(`a ${event} during a backup calls it off and waits for it`, async () => {
      const { world, controller } = await running();
      let signal: AbortSignal | undefined;
      let finish!: () => void;
      const backup = controller.backUp((access) => ((signal = access.signal), new Promise<void>((resolve) => (finish = resolve))));
      await until(world, () => Boolean(signal));
      let stopped: Promise<HostState> | undefined;
      if (event === 'server crash') world.server.end();
      else if (event === 'database crash') {
        world.postgresRunning = false;
        await world.clock.advance(1000);
      } else stopped = controller[event]();
      await world.clock.settle();
      assert.equal(signal!.aborted, true);
      assert.ok(!world.log.includes('postgres.stop'), 'PostgreSQL waits for the backup');
      // Another program could take its port: the server goes at once, however long the backup takes.
      if (event === 'database crash') assert.equal(world.server.alive, false, 'the server waited for the backup');
      finish();
      await backup;
      if (stopped) {
        assert.equal((await stopped).phase, 'stopped');
        assert.equal(world.processes, 0);
      } else {
        await world.clock.advance(1000);
        await until(world, () => controller.state().phase === 'running');
      }
    });
  }
});

test('two changes to host.json do not lose one another', async () => {
  const { world, controller } = await running();
  await Promise.all([
    controller.updateConfig((c) => ({ ...c, keepAwake: false })),
    controller.updateConfig((c) => ({ ...c, startWithWindows: true })),
  ]);
  assert.equal(world.config!.keepAwake, false);
  assert.equal(world.config!.startWithWindows, true);
});

describe('who may create projects', () => {
  test('a new host lets only the host, and tells the server so', async () => {
    const { world, controller } = await running();
    assert.equal(world.config!.projectCreation, 'admins');
    assert.equal(world.servers[0]!.projectCreation, 'admins');
    assert.equal(controller.projectCreation(), 'admins');
  });

  test('a change is saved and the running server takes it, without a restart', async () => {
    const { world, controller, phases } = await running();
    await controller.setProjectCreation('everyone');
    assert.equal(world.config!.projectCreation, 'everyone');
    assert.equal(world.servers[0]!.projectCreation, 'everyone');
    assert.equal(controller.projectCreation(), 'everyone');
    assert.equal(world.servers.length, 1);
    assert.deepEqual(phases.filter((p) => p !== 'running'), []);
  });

  test('a change is still there after stopping and after the app starts again', async () => {
    const { world, controller, open } = await running();
    await controller.setProjectCreation('everyone');
    await controller.stop();
    assert.equal(controller.projectCreation(), 'everyone');
    const next = open().controller;
    await next.initialize();
    assert.equal(next.projectCreation(), 'everyone');
    await next.start();
    assert.equal(world.servers.at(-1)!.projectCreation, 'everyone');
  });

  test('while stopped it is saved for the next start', async () => {
    const { world, controller } = await running();
    await controller.stop();
    await controller.setProjectCreation('everyone');
    assert.equal(world.config!.projectCreation, 'everyone');
    await controller.start();
    assert.equal(world.servers.at(-1)!.projectCreation, 'everyone');
  });

  test('a change that cannot be saved is not sent to the server, and says so', async () => {
    const { world, controller } = await running();
    world.failing('writeConfig', new HostError('config_write_failed'));
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'not_saved' });
    assert.equal(world.servers[0]!.projectCreation, 'admins');
    assert.equal(controller.projectCreation(), 'admins');
  });

  test('a server that does not take it is said, and the choice stays saved for the next start', async () => {
    const { world, controller } = await running();
    world.servers[0]!.takes = false;
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'not_applied' });
    assert.equal(world.config!.projectCreation, 'everyone');
    assert.equal(controller.projectCreation(), 'everyone');
  });

  /** Resolves a held step. */
  const gate = () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    return { held, release };
  };

  test('a change while the server process is being started reaches it', async () => {
    const { world, controller } = host();
    await controller.setUp(INPUT);
    const release = world.holding('startServer');
    const started = controller.start();
    await until(world, () => world.log.includes('startServer'));
    await controller.setProjectCreation('everyone');
    release();
    await started;
    await world.clock.settle();
    assert.equal(world.server.projectCreation, 'everyone');
    assert.equal(controller.activeProjectCreation(), undefined);
  });

  test('a change while a start is reading host.json is not overwritten by the older value', async () => {
    const { world, controller } = host();
    await controller.setUp(INPUT);
    const read = world.parts.readConfig;
    const { held, release } = gate();
    let reads = 0;
    world.parts.readConfig = async () => {
      const first = reads++ === 0;
      const config = await read();
      if (first) await held;
      return config;
    };
    const started = controller.start();
    await until(world, () => reads > 0);
    const changed = controller.setProjectCreation('everyone');
    await world.clock.settle();
    release();
    await Promise.all([started, changed]);
    await world.clock.settle();
    assert.equal(world.server.projectCreation, 'everyone');
    assert.equal(controller.projectCreation(), 'everyone');
  });

  test('a change while hosting is stopping is for the next start, with nothing to report', async () => {
    const { world, controller } = await running();
    const server = world.server;
    const stop = server.stop.bind(server);
    const { held, release } = gate();
    server.stop = async () => {
      await held;
      await stop();
    };
    server.takes = false;
    const stopped = controller.stop();
    await until(world, () => controller.state().phase === 'stopping');
    await controller.setProjectCreation('everyone');
    release();
    await stopped;
    await controller.start();
    assert.equal(world.server.projectCreation, 'everyone');
    assert.equal(controller.activeProjectCreation(), undefined);
  });

  test('a change the server had not answered when hosting stopped has nothing to report', async () => {
    const { world, controller } = await running();
    const { held, release } = gate();
    world.server.setProjectCreation = async () => {
      await held;
      return false;
    };
    const changed = controller.setProjectCreation('everyone');
    await world.clock.settle();
    const stopped = controller.stop();
    release();
    await Promise.all([changed, stopped]);
  });

  test('what the server still does is told until it takes a choice', async () => {
    const { world, controller } = await running();
    await controller.setProjectCreation('everyone');
    world.server.takes = false;
    await assert.rejects(controller.setProjectCreation('admins'), { code: 'not_applied' });
    assert.equal(controller.projectCreation(), 'admins');
    assert.equal(controller.activeProjectCreation(), 'everyone');
    world.server.takes = true;
    await controller.setProjectCreation('admins');
    assert.equal(controller.activeProjectCreation(), undefined);
  });

  test('what the server still does is told until it is started again', async () => {
    const { world, controller } = await running();
    world.server.takes = false;
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'not_applied' });
    assert.equal(controller.activeProjectCreation(), 'admins');
    await controller.stop();
    assert.equal(controller.activeProjectCreation(), undefined);
    await controller.start();
    assert.equal(world.server.projectCreation, 'everyone');
    assert.equal(controller.activeProjectCreation(), undefined);
  });

  test('there is no choice to make before setup', async () => {
    const { controller } = host();
    await controller.initialize();
    assert.equal(controller.projectCreation(), undefined);
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'not_set_up' });
  });
});

test('a development run looks for the server port from where it is told', async () => {
  const { world, controller } = host();
  world.parts.firstServerPort = 50123;
  world.busyPorts.add(50123);
  await controller.setUp(INPUT);
  assert.equal(world.config!.port, 50124);
});

test('whether anything may still be running is answered after a stop too', async () => {
  const { world, controller } = await running();
  await controller.stop();
  assert.equal(await controller.mayStillRun(), false);
  world.failing('readConfig', new HostError('config_damaged'), 9);
  await controller.stop();
  assert.equal(await controller.mayStillRun(), false);
  const other = await running();
  other.world.failing('postgres.stop', new HostError('stop_failed'));
  await other.controller.stop();
  assert.equal(await other.controller.mayStillRun(), true);
});

describe('host.json while the workspaces are moved', () => {
  const other = (config: HostConfig): HostConfig => ({ ...config, displayName: 'The other one', keepAwake: true });
  /** A stopped host with a setting that is being written, held at the write. */
  async function saving() {
    const h = await running();
    await h.controller.stop();
    const write = h.world.holding('writeConfig');
    const saved = h.controller.updateConfig((c) => ({ ...c, keepAwake: false }));
    await h.world.clock.settle();
    return { ...h, write, saved };
  }

  test('a setting on its way is written before anything moves the files', async () => {
    const { world, controller, write, saved } = await saving();
    const release = controller.hold();
    let moved = false;
    const moving = controller.locked(async () => {
      moved = true;
      world.config = other(world.config!);
    });
    await world.clock.settle();
    assert.equal(moved, false);
    write();
    await saved;
    await moving;
    release();
    assert.deepEqual([world.config!.displayName, world.config!.keepAwake], ['The other one', true]);
  });

  // A restore stops hosting and then moves the folders itself.
  test('stopping does not answer while a setting is still being written', async () => {
    const { world, controller, write, saved } = await saving();
    controller.hold();
    let stopped = false;
    const stopping = controller.stop().then(() => (stopped = true));
    await world.clock.settle();
    assert.equal(stopped, false);
    write();
    await saved;
    await stopping;
  });

  test('no setting is changed while the files are held', async () => {
    const { world, controller } = await running();
    const release = controller.hold();
    await assert.rejects(controller.updateConfig((c) => ({ ...c, keepAwake: false })), { code: 'busy' });
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'busy' });
    assert.deepEqual([world.config!.keepAwake, world.config!.projectCreation], [true, 'admins']);
    release();
    await controller.setProjectCreation('everyone');
    assert.equal(world.config!.projectCreation, 'everyone');
  });

  test('no setting is changed while the switch of a restore is unfinished', async () => {
    const { world, controller } = await running();
    await controller.stop();
    world.restoring = { canFinish: false, config: other(world.config!) };
    await assert.rejects(controller.setProjectCreation('everyone'), { code: 'busy' });
    await assert.rejects(controller.updateConfig((c) => ({ ...c, keepAwake: false })), { code: 'busy' });
    assert.deepEqual([world.config!.keepAwake, world.config!.projectCreation], [true, 'admins']);
  });
});

test('a start says when it checks the data, and then when it starts the server', async () => {
  const { world, controller } = await running();
  await controller.stop();
  world.behaviours.push('hang');
  const steps: string[] = [];
  controller.onChange((s) => s.phase === 'starting' && steps.at(-1) !== s.step && steps.push(s.step!));
  void controller.start();
  await until(world, () => steps.at(-1) === 'checking');
  world.servers.at(-1)!.check();
  await until(world, () => steps.at(-1) === 'server');
  assert.deepEqual(steps, ['installing', 'database', 'checking', 'server']);
  await controller.stop();
});

test('the accounts are reached only while the host runs and its data is left alone', async () => {
  const { world, controller } = await running();
  await controller.accounts({ task: 'listAccounts' });
  assert.deepEqual(world.log, ['admin.listAccounts']);
  const release = controller.hold();
  await assert.rejects(controller.accounts({ task: 'listAccounts' }), { code: 'busy' });
  release();
  await controller.stop();
  await assert.rejects(controller.accounts({ task: 'listAccounts' }), { code: 'not_running' });
});
