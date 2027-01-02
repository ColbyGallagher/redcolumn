import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { UpdateService, canSelfUpdate, canSelfUpdateMac, updateChannel, type NativeUpdater, type UpdateState } from './update-service.ts';

class FakeNative extends EventEmitter {
  installs: [boolean, boolean][] = [];
  /** What checkForUpdates does: emit events, then resolve. */
  onCheck: () => void | Promise<void> = () => this.emit('update-not-available');
  /** Like electron-updater with autoDownload: a check that finds an update starts a download, or hands back the running one. */
  autoDownload = false;
  /** Whether cancelling the running download stops it. */
  stoppable = true;
  downloadsStarted = 0;
  cancels = 0;
  private download: { promise: Promise<void>; finish(): void; fail(err: Error): void } | null = null;
  async checkForUpdates() {
    await this.onCheck();
    if (!this.autoDownload) return null;
    if (this.download) {
      // electron-updater: "Downloading update (already in progress)". A fresh token, not the running download's.
      return { cancellationToken: { cancel: () => undefined }, downloadPromise: this.download.promise };
    }
    let finish!: () => void;
    let fail!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const download = { promise, finish, fail };
    this.download = download;
    this.downloadsStarted++;
    promise.catch(() => undefined).finally(() => {
      if (this.download === download) this.download = null;
    });
    return {
      cancellationToken: {
        cancel: () => {
          this.cancels++;
          if (this.stoppable) download.fail(new Error('cancelled'));
        },
      },
      downloadPromise: promise,
    };
  }
  finishDownload(version: string) {
    this.download?.finish();
    this.emit('update-downloaded', { version });
  }
  quitAndInstall(silent: boolean, run: boolean) {
    this.installs.push([silent, run]);
  }
}

const release = { tag: 'v0.2.0', url: 'https://github.com/ColbyGallagher/redcolumn/releases/tag/v0.2.0' };

function service(opts: { native?: FakeNative | null; latest?: typeof release | null; unsaved?: boolean; now?: () => number; releasePageOnError?: boolean }) {
  const states: UpdateState[] = [];
  const native = opts.native === undefined ? null : opts.native;
  const svc = new UpdateService({
    current: '0.1.8',
    native: native as unknown as NativeUpdater | null,
    fetchLatest: async () => (opts.latest === undefined ? release : opts.latest),
    hasUnsavedChanges: () => opts.unsaved ?? false,
    releasePageOnError: opts.releasePageOnError,
    stallMs: 1000,
    stopWaitMs: 20,
    now: opts.now,
  });
  svc.onChange = (s) => states.push(s);
  return { svc, states };
}

test('without a native updater a newer release is offered with its page', async () => {
  const { svc } = service({});
  assert.deepEqual(await svc.check(), { status: 'available', current: '0.1.8', latest: '0.2.0', url: release.url });
});

test('the same or an older release is the latest', async () => {
  assert.equal((await service({ latest: { ...release, tag: 'v0.1.8' } }).svc.check()).status, 'latest');
  assert.equal((await service({ latest: { ...release, tag: 'v0.1.0' } }).svc.check()).status, 'latest');
});

test('a release that cannot be read is unavailable', async () => {
  assert.equal((await service({ latest: null }).svc.check()).status, 'unavailable');
});

test('the native updater downloads in the background and reports each whole percent once', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
    native.emit('download-progress', { percent: 10.2 });
    native.emit('download-progress', { percent: 10.9 });
    native.emit('download-progress', { percent: 55 });
  };
  const { svc, states } = service({ native });
  const state = await svc.check();
  assert.deepEqual(state, { status: 'downloading', current: '0.1.8', latest: '0.2.0', percent: 55 });
  assert.deepEqual(
    states.map((s) => s.percent),
    [undefined, 0, 10, 55],
  );
  native.emit('update-downloaded', { version: '0.2.0' });
  assert.deepEqual(svc.state, { status: 'ready', current: '0.1.8', latest: '0.2.0' });
});

test('a check does not disturb a download or a finished download', async () => {
  const native = new FakeNative();
  let checks = 0;
  native.onCheck = () => {
    checks++;
    native.emit('update-available', { version: '0.2.0' });
  };
  const { svc } = service({ native });
  await svc.check();
  assert.equal((await svc.check()).status, 'downloading');
  native.emit('update-downloaded', { version: '0.2.0' });
  assert.equal((await svc.check()).status, 'ready');
  assert.equal(checks, 1);
});

test('checks that overlap share one request', async () => {
  const native = new FakeNative();
  let checks = 0;
  native.onCheck = async () => {
    checks++;
    await new Promise((r) => setTimeout(r, 5));
    native.emit('update-not-available');
  };
  const { svc } = service({ native });
  const [a, b] = await Promise.all([svc.check(), svc.check()]);
  assert.equal(checks, 1);
  assert.equal(a.status, 'latest');
  assert.equal(b.status, 'latest');
});

test('an error while checking is unavailable, and a later check can succeed', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('error', new Error('offline'));
    throw new Error('offline');
  };
  const { svc } = service({ native });
  assert.equal((await svc.check()).status, 'unavailable');
  native.onCheck = () => native.emit('update-not-available');
  assert.equal((await svc.check()).status, 'latest');
});

test('an error after the download finished keeps it ready', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
    native.emit('update-downloaded', { version: '0.2.0' });
  };
  const { svc } = service({ native });
  await svc.check();
  native.emit('error', new Error('late'));
  assert.equal(svc.state.status, 'ready');
});

test('a native check that says nothing is not left checking', async () => {
  const native = new FakeNative();
  native.onCheck = () => undefined;
  assert.equal((await service({ native }).svc.check()).status, 'unavailable');
});

test('install restarts silently into a ready update', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
    native.emit('update-downloaded', { version: '0.2.0' });
  };
  const { svc } = service({ native });
  await svc.check();
  assert.deepEqual(svc.install(), { ok: true });
  assert.deepEqual(native.installs, [[true, true]]);
});

test('install does not restart over unsaved changes', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
    native.emit('update-downloaded', { version: '0.2.0' });
  };
  const { svc } = service({ native, unsaved: true });
  await svc.check();
  const result = svc.install();
  assert.equal(result.ok, false);
  assert.deepEqual(native.installs, []);
});

test('install needs a downloaded update', async () => {
  assert.equal(service({ native: new FakeNative() }).svc.install().ok, false);
  const { svc } = service({});
  await svc.check();
  assert.equal(svc.install().ok, false);
});

/** A native updater whose checks find 0.2.0 and start downloading it. */
function downloading() {
  const native = new FakeNative();
  native.autoDownload = true;
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
  };
  return native;
}

test('a download that keeps making progress is not disturbed by a check', async () => {
  const native = downloading();
  let t = 0;
  const { svc } = service({ native, now: () => t });
  await svc.check();
  t = 900;
  native.emit('download-progress', { percent: 40 });
  t = 1500;
  assert.equal((await svc.check()).status, 'downloading');
  assert.equal(native.cancels, 0);
  assert.equal(native.downloadsStarted, 1);
});

test('a stalled download is cancelled and a fresh one started', async () => {
  const native = downloading();
  let t = 0;
  const { svc } = service({ native, now: () => t });
  await svc.check();
  native.emit('download-progress', { percent: 40 });
  t = 2000;
  const state = await svc.check();
  assert.equal(native.cancels, 1, 'the stalled download is cancelled');
  assert.equal(native.downloadsStarted, 2, 'not handed the stalled download back');
  assert.equal(state.status, 'downloading');
  native.finishDownload('0.2.0');
  assert.equal(svc.state.status, 'ready');
});

test('a stalled download that will not stop is left to the next launch', async () => {
  const native = downloading();
  native.stoppable = false;
  let t = 0;
  const { svc } = service({ native, now: () => t });
  await svc.check();
  t = 2000;
  assert.equal((await svc.check()).status, 'unavailable');
  assert.equal(native.downloadsStarted, 1);
  // It may still finish; then it is ready to install.
  native.finishDownload('0.2.0');
  assert.equal(svc.state.status, 'ready');
});

test('only the packaged Windows app updates itself, on x64 or on Arm', () => {
  assert.equal(canSelfUpdate({ packaged: true, platform: 'win32', arch: 'x64' }), true);
  assert.equal(canSelfUpdate({ packaged: true, platform: 'win32', arch: 'arm64' }), true);
  assert.equal(canSelfUpdate({ packaged: true, platform: 'win32', arch: 'ia32' }), false);
  assert.equal(canSelfUpdate({ packaged: false, platform: 'win32', arch: 'x64' }), false);
  assert.equal(canSelfUpdate({ packaged: true, platform: 'darwin', arch: 'arm64' }), false);
  assert.equal(canSelfUpdate({ packaged: true, platform: 'linux', arch: 'x64' }), false);
});

test('Windows on Arm reads its own update file, never the x64 latest.yml', () => {
  assert.equal(updateChannel('arm64'), 'latest-arm64');
  assert.equal(updateChannel('x64'), null);
});

test('the packaged Mac app updates itself on Apple Silicon and Intel', () => {
  assert.equal(canSelfUpdateMac({ packaged: true, platform: 'darwin', arch: 'arm64' }), true);
  assert.equal(canSelfUpdateMac({ packaged: true, platform: 'darwin', arch: 'x64' }), true);
  assert.equal(canSelfUpdateMac({ packaged: false, platform: 'darwin', arch: 'arm64' }), false);
  assert.equal(canSelfUpdateMac({ packaged: true, platform: 'win32', arch: 'x64' }), false);
});

test('with releasePageOnError a failed check offers the release page', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('error', new Error('The app’s folder cannot be written to.'));
  };
  const { svc } = service({ native, releasePageOnError: true });
  assert.deepEqual(await svc.check(), { status: 'available', current: '0.1.8', latest: '0.2.0', url: release.url });
});

test('with releasePageOnError a check that throws, with no newer release, is the latest', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    throw new Error('offline');
  };
  assert.equal((await service({ native, releasePageOnError: true, latest: { ...release, tag: 'v0.1.8' } }).svc.check()).status, 'latest');
  assert.equal((await service({ native, releasePageOnError: true, latest: null }).svc.check()).status, 'unavailable');
});

test('with releasePageOnError a download that fails offers the release page', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
  };
  const { svc, states } = service({ native, releasePageOnError: true });
  assert.equal((await svc.check()).status, 'downloading');
  native.emit('error', new Error('The download does not match its checksum.'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(states.at(-1), { status: 'available', current: '0.1.8', latest: '0.2.0', url: release.url });
});

/** A native updater with a downloaded update, and a record of the order things happen in. */
function hosted(opts: { stops?: boolean; unsavedAfter?: boolean; declined?: boolean; noInstaller?: boolean } = {}) {
  const log: string[] = [];
  const native = new FakeNative();
  // Where electron-updater has nothing to run, it says why at once and does not quit.
  native.quitAndInstall = () => void (opts.noInstaller ? native.emit('error', new Error('No update filepath provided')) : log.push('installer started'));
  let unsaved = false;
  let release!: () => void;
  const svc = new UpdateService({
    current: '0.1.8',
    native: native as unknown as NativeUpdater,
    fetchLatest: async () => release as never,
    hasUnsavedChanges: () => unsaved,
    beforeInstall: () => {
      log.push('stopping hosting');
      return new Promise((resolve) => {
        release = () => {
          log.push('hosting stopped');
          unsaved = opts.unsavedAfter ?? false;
          resolve(opts.declined ? 'declined' : opts.stops === false ? null : () => log.push('hosting started again'));
        };
      });
    },
  });
  native.emit('update-downloaded', { version: '0.2.0' });
  return { svc, log, stopped: () => release() };
}

test('restarting into an update starts the installer only once hosting has stopped', async () => {
  const h = hosted();
  const first = h.svc.install();
  const second = h.svc.install();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.log, ['stopping hosting']);
  h.stopped();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(h.log, ['stopping hosting', 'hosting stopped', 'installer started']);
});

test('no installer runs where hosting would not stop', async () => {
  const h = hosted({ stops: false });
  const result = h.svc.install();
  h.stopped();
  assert.equal((await result).ok, false);
  assert.ok(!h.log.includes('installer started'));
});

test('changes made while hosting stopped call the install off, and hosting starts again', async () => {
  const h = hosted({ unsavedAfter: true });
  const result = h.svc.install();
  h.stopped();
  assert.deepEqual(await result, { ok: false, reason: 'Save or close the documents with unsaved changes first.' });
  assert.deepEqual(h.log, ['stopping hosting', 'hosting stopped', 'hosting started again']);
});

test('an update waiting for the quit can be left for another time', () => {
  const native = Object.assign(new FakeNative(), { autoInstallOnAppQuit: true });
  const { svc } = service({ native });
  assert.equal(svc.installsOnQuit(), false);
  native.emit('update-downloaded', { version: '0.2.0' });
  assert.equal(svc.installsOnQuit(), true);
  svc.holdInstallOnQuit();
  assert.equal(native.autoInstallOnAppQuit, false);
  assert.equal(svc.installsOnQuit(), false);
});

test('an installer that will not start brings hosting back and says so', async () => {
  const h = hosted({ noInstaller: true });
  const result = h.svc.install();
  h.stopped();
  assert.deepEqual(await result, { ok: false, reason: 'The update could not be installed.' });
  assert.deepEqual(h.log, ['stopping hosting', 'hosting stopped', 'hosting started again']);
});

test('saying no to stopping hosting leaves the update for later, with nothing to tell', async () => {
  const h = hosted({ declined: true });
  const result = h.svc.install();
  h.stopped();
  assert.deepEqual(await result, { ok: false, reason: '' });
  assert.ok(!h.log.includes('installer started'));
});

test('release notes from native updater are parsed and preserved through downloading to ready', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0', releaseNotes: '### Features\n- New tool\n### Fixes\n- Bug fix' });
    native.emit('download-progress', { percent: 50 });
  };
  const { svc } = service({ native });
  const downloadingState = await svc.check();
  const expectedNotes = [
    { title: 'Features', items: ['New tool'] },
    { title: 'Fixes', items: ['Bug fix'] },
  ];
  assert.deepEqual(downloadingState.notes, expectedNotes);
  native.emit('update-downloaded', { version: '0.2.0' });
  assert.equal(svc.state.status, 'ready');
  assert.deepEqual(svc.state.notes, expectedNotes);
});

test('when native updater omits release notes, they are fetched from GitHub for that version', async () => {
  const native = new FakeNative();
  native.onCheck = () => {
    native.emit('update-available', { version: '0.2.0' });
    native.emit('update-downloaded', { version: '0.2.0' });
  };
  const { svc } = service({
    native,
    latest: { ...release, body: '## What\'s Changed\n* Faster startup by @dev in https://github.com/ColbyGallagher/redcolumn/pull/1' } as typeof release,
  });
  await svc.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(svc.state.status, 'ready');
  assert.deepEqual(svc.state.notes, [{ title: "What's Changed", items: ['Faster startup'] }]);
});

test('without a native updater, available state includes parsed release notes', async () => {
  const { svc } = service({
    latest: { ...release, body: '- Improved snapping\n- Fixed export crash' } as typeof release,
  });
  const state = await svc.check();
  assert.equal(state.status, 'available');
  assert.deepEqual(state.notes, [{ items: ['Improved snapping', 'Fixed export crash'] }]);
});

test('installsOnQuit is false when autoInstallOnAppQuit is disabled', () => {
  const native = Object.assign(new FakeNative(), { autoInstallOnAppQuit: false });
  const { svc } = service({ native });
  native.emit('update-downloaded', { version: '0.2.0' });
  assert.equal(svc.state.status, 'ready');
  assert.equal(svc.installsOnQuit(), false);
});
