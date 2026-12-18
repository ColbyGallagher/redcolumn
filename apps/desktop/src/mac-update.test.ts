import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  BUNDLE_NAME,
  MacUpdater,
  bundlePath,
  cannotReplace,
  downloadUrl,
  INSTALL_SCRIPT,
  installArgs,
  isReleaseUrl,
  macUpdateFile,
  parseUpdateInfo,
  pickDmg,
  verifySha512,
} from './mac-update.ts';
import os from 'node:os';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-macupd-'));
/** The install script runs under /bin/sh on a Mac or Linux; there is none to run it on Windows. */
const sh = { skip: process.platform === 'win32' ? 'needs /bin/sh' : false };
const sha = (bytes: string | Uint8Array) => createHash('sha512').update(bytes).digest('base64');

const ARM = sha('arm64 image');
const X64 = sha('x64 image');
/** The shape electron-builder writes (updateInfoBuilder: version, files, path, sha512, releaseDate). */
const yml = (version: string) => `version: ${version}
files:
  - url: redcolumn-arm64.dmg
    sha512: ${ARM}
    size: 11
  - url: redcolumn-x64.dmg
    sha512: ${X64}
    size: 9
path: redcolumn-arm64.dmg
sha512: ${ARM}
releaseDate: '2026-11-02T10:00:00.000Z'
`;

test('each architecture reads its own update file', () => {
  assert.equal(macUpdateFile('arm64'), 'latest-arm64-mac.yml');
  assert.equal(macUpdateFile('x64'), 'latest-mac.yml');
});

test('the update file gives the version and every file with its checksum', () => {
  assert.deepEqual(parseUpdateInfo(yml('0.3.0')), {
    version: '0.3.0',
    files: [
      { url: 'redcolumn-arm64.dmg', sha512: ARM, size: 11 },
      { url: 'redcolumn-x64.dmg', sha512: X64, size: 9 },
    ],
  });
  // Quoted values, CRLF line ends and a file without a checksum (skipped).
  assert.deepEqual(parseUpdateInfo(`version: '1.2.3'\r\nfiles:\r\n  - url: "a-x64.dmg"\r\n    sha512: '${X64}'\r\n  - url: b.zip\r\n`), {
    version: '1.2.3',
    files: [{ url: 'a-x64.dmg', sha512: X64 }],
  });
  assert.equal(parseUpdateInfo('files:\n  - url: a.dmg\n'), null);
  assert.equal(parseUpdateInfo('<html>Not Found</html>'), null);
});

test('only the DMG for this architecture, with a plain name and a real checksum, is chosen', () => {
  const info = parseUpdateInfo(yml('0.3.0'))!;
  assert.equal(pickDmg(info, 'arm64')?.url, 'redcolumn-arm64.dmg');
  assert.equal(pickDmg(info, 'x64')?.url, 'redcolumn-x64.dmg');
  assert.equal(pickDmg({ version: '1.0.0', files: [info.files[1]!] }, 'arm64'), null);
  assert.equal(pickDmg({ version: '1.0.0', files: [{ url: 'redcolumn-universal.dmg', sha512: ARM }] }, 'arm64')?.url, 'redcolumn-universal.dmg');
  for (const url of ['../redcolumn-arm64.dmg', 'x/redcolumn-arm64.dmg', 'redcolumn-arm64.zip', '.redcolumn-arm64.dmg'])
    assert.equal(pickDmg({ version: '1.0.0', files: [{ url, sha512: ARM }] }, 'arm64'), null, url);
  assert.equal(pickDmg({ version: '1.0.0', files: [{ url: 'redcolumn-arm64.dmg', sha512: 'abc' }] }, 'arm64'), null);
});

test('downloads come from the release of that version only', () => {
  assert.equal(downloadUrl('0.3.0', 'redcolumn-arm64.dmg'), 'https://github.com/ColbyGallagher/redcolumn/releases/download/v0.3.0/redcolumn-arm64.dmg');
  assert.throws(() => downloadUrl('0.3.0/../x', 'a.dmg'));
  assert.throws(() => downloadUrl('0.3.0', '../a.dmg'));
});

test('the checksum must match the file exactly', async () => {
  const dir = tmp();
  const file = path.join(dir, 'a.dmg');
  fs.writeFileSync(file, 'arm64 image');
  assert.equal(await verifySha512(file, ARM), true);
  assert.equal(await verifySha512(file, X64), false);
  assert.equal(await verifySha512(file, ''), false);
  assert.equal(await verifySha512(file, ARM.slice(0, -4)), false);
  fs.rmSync(dir, { recursive: true });
});

test('the bundle is found from the executable inside it', () => {
  assert.equal(bundlePath('/Applications/redcolumn.app/Contents/MacOS/redcolumn'), '/Applications/redcolumn.app');
  assert.equal(bundlePath('/Applications/My Apps/redcolumn 2.app/Contents/MacOS/redcolumn'), '/Applications/My Apps/redcolumn 2.app');
  assert.equal(bundlePath('/usr/local/bin/electron'), null);
});

test('an app on the disk image, translocated or in a read-only folder is not replaced', sh, async () => {
  assert.match((await cannotReplace(null))!, /bundle/);
  assert.match((await cannotReplace('/Volumes/redcolumn/redcolumn.app'))!, /folder/);
  assert.match((await cannotReplace('/private/var/folders/x/AppTranslocation/ABC/d/redcolumn.app'))!, /folder/);
  const dir = tmp();
  const app = path.join(dir, BUNDLE_NAME);
  fs.mkdirSync(app);
  assert.equal(await cannotReplace(app), null);
  if (process.getuid?.() !== 0) {
    fs.chmodSync(dir, 0o555);
    assert.match((await cannotReplace(app))!, /written/);
    fs.chmodSync(dir, 0o755);
  }
  fs.rmSync(dir, { recursive: true });
});

test('the install script is fixed text: no path or version is ever written into it', () => {
  const args = installArgs({ pid: 123, dmg: "/a b/it's \"$(touch x)\".dmg", app: '/Applications/redcolumn.app', failedFile: '/x/failed', version: '0.3.0', relaunch: true });
  assert.deepEqual(args, ['123', "/a b/it's \"$(touch x)\".dmg", '/Applications/redcolumn.app', '/x/failed', '0.3.0', '1']);
  assert.ok(!INSTALL_SCRIPT.includes('touch') && !INSTALL_SCRIPT.includes('/Applications'));
  assert.equal(installArgs({ pid: 123, dmg: '/a', app: '/b', failedFile: '/c', version: '0.3.0', relaunch: false })[5], '0');
});

test('the install arguments refuse a bad process id and relative paths', () => {
  for (const pid of [0, -1, 1.5, NaN]) assert.throws(() => installArgs({ pid, dmg: '/a', app: '/b', failedFile: '/c', version: '1.0.0', relaunch: false }), /process id/);
  assert.throws(() => installArgs({ pid: 1, dmg: 'a', app: '/b', failedFile: '/c', version: '1.0.0', relaunch: false }), /absolute/);
  assert.throws(() => installArgs({ pid: 1, dmg: '/a', app: '-rf', failedFile: '/c', version: '1.0.0', relaunch: false }), /absolute/);
});

/**
 * Runs the install script with stand-ins for hdiutil, ditto, xattr and open, on a fake app in a
 * temporary folder (never the real app). The fake hdiutil "mounts" by making the new bundle.
 */
function runInstall(opts: { mountFails?: boolean; relaunch?: boolean } = {}) {
  const root = tmp();
  // A space, a quote and shell syntax, to prove the paths are never read as code.
  const apps = path.join(root, "Apps it's $(touch pwned) `x` \"y\"");
  const app = path.join(apps, BUNDLE_NAME);
  fs.mkdirSync(path.join(app, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'which'), 'old');
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const dmg = path.join(data, 'redcolumn-arm64.dmg');
  fs.writeFileSync(dmg, 'image');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(root, 'log');
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub(
    'hdiutil',
    opts.mountFails
      ? 'echo "hdiutil $1" >> "$LOG"; [ "$1" = attach ] && exit 1; exit 0'
      : `echo "hdiutil $1" >> "$LOG"
if [ "$1" = attach ]; then
  while [ "$1" != -mountpoint ]; do shift; done
  mkdir -p "$2/${BUNDLE_NAME}/Contents" && echo new > "$2/${BUNDLE_NAME}/Contents/which"
fi
if [ "$1" = detach ]; then rm -rf "$2/${BUNDLE_NAME}"; fi
exit 0`,
  );
  stub('ditto', 'cp -R "$1" "$2"');
  stub('xattr', 'echo "xattr $*" >> "$LOG"');
  stub('open', 'echo "open $*" >> "$LOG"');
  // A process that has already exited: the script does not wait.
  const done = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' });
  const pid = Number(done.stdout.trim());
  const failed = path.join(data, 'failed');
  const script = path.join(data, 'install.sh');
  fs.writeFileSync(script, INSTALL_SCRIPT);
  const args = installArgs({ pid, dmg, app, failedFile: failed, version: '0.3.0', relaunch: opts.relaunch ?? true });
  const result = spawnSync('/bin/sh', [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, TMPDIR: root } });
  const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
  const out = { status: result.status, app, apps, dmg, which: read(path.join(app, 'Contents', 'which')), failed: read(failed), log: read(log) ?? '', leftovers: fs.readdirSync(apps).filter((n) => n !== BUNDLE_NAME), pwned: fs.existsSync(path.join(root, 'pwned')) || fs.existsSync(path.join(process.cwd(), 'pwned')), dmgKept: fs.existsSync(dmg) };
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

test('the install script is valid shell', sh, () => {
  const dir = tmp();
  const file = path.join(dir, 'install.sh');
  fs.writeFileSync(file, INSTALL_SCRIPT);
  assert.equal(spawnSync('/bin/sh', ['-n', file]).status, 0);
  fs.rmSync(dir, { recursive: true });
});

test('the install script swaps in the new app, clears quarantine and opens it again', sh, () => {
  const r = runInstall();
  assert.equal(r.status, 0);
  assert.equal(r.pwned, false);
  assert.equal(r.which, 'new\n');
  assert.deepEqual(r.leftovers, [], 'no staged or old copy is left beside the app');
  assert.equal(r.failed, null);
  assert.equal(r.dmgKept, false, 'the downloaded image is deleted');
  assert.match(r.log, /^hdiutil attach$/m);
  assert.match(r.log, /^hdiutil detach$/m);
  assert.match(r.log, /^xattr -dr com\.apple\.quarantine .*\.redcolumn-update-\d+\.app$/m);
  assert.ok(r.log.trimEnd().endsWith(`open ${r.app}`));
});

test('installed on quit, the app is not opened again', sh, () => {
  const r = runInstall({ relaunch: false });
  assert.equal(r.which, 'new\n');
  assert.doesNotMatch(r.log, /^open /m);
});

test('a failed install keeps the old app, notes the failure and reopens it', sh, () => {
  const r = runInstall({ mountFails: true });
  assert.equal(r.status, 1);
  assert.equal(r.which, 'old');
  assert.deepEqual(r.leftovers, []);
  assert.equal(r.failed, '0.3.0 mount\n');
  assert.equal(r.dmgKept, true);
  assert.ok(r.log.trimEnd().endsWith(`open ${r.app}`));
});

/** A MacUpdater on a fake app in a temporary folder, with a fake network. */
function updater(opts: { maxBytes?: number; files?: Record<string, string | number | { redirect: string }>; failed?: string; arch?: string; current?: string } = {}) {
  const root = tmp();
  const app = path.join(root, BUNDLE_NAME);
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  const dir = path.join(root, 'pending-update');
  if (opts.failed) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'failed'), opts.failed);
  }
  const files: Record<string, string | number | { redirect: string }> = opts.files ?? {
    'latest/download/latest-arm64-mac.yml': yml('0.3.0'),
    'download/v0.3.0/redcolumn-arm64.dmg': 'arm64 image',
  };
  const fetched: string[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    fetched.push(url);
    const body = files[url] ?? files[url.replace('https://github.com/ColbyGallagher/redcolumn/releases/', '')];
    if (body && typeof body === 'object') {
      // The updater follows redirects itself, so it can check where each one goes.
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: body.redirect } });
    }
    if (typeof body === 'string') return new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } });
    return new Response('Not Found', { status: typeof body === 'number' ? body : 404 });
  }) as unknown as typeof fetch;
  const scripts: string[] = [];
  const argv: string[][] = [];
  let quits = 0;
  const u = new MacUpdater({
    current: opts.current ?? '0.2.0',
    arch: opts.arch ?? 'arm64',
    execPath: path.join(app, 'Contents', 'MacOS', 'redcolumn'),
    pid: 4242,
    dir,
    fetch: fakeFetch,
    runScript: (s, args) => {
      scripts.push(fs.readFileSync(s, 'utf8'));
      argv.push(args);
    },
    quit: () => quits++,
    maxBytes: opts.maxBytes,
  });
  const events: string[] = [];
  for (const e of ['update-available', 'update-not-available', 'update-downloaded', 'error']) u.on(e, (info?: { version?: string } | Error) => events.push(info instanceof Error ? `error: ${info.message}` : info?.version ? `${e} ${info.version}` : e));
  const percents: number[] = [];
  u.on('download-progress', (p: { percent: number }) => percents.push(p.percent));
  return { u, root, app, dir, events, percents, fetched, scripts, argv, quits: () => quits, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a newer release is downloaded, checked and installed by a script after quitting', sh, async () => {
  const t = updater();
  const result = await t.u.checkForUpdates();
  await result!.downloadPromise;
  assert.deepEqual(t.events, ['update-available 0.3.0', 'update-downloaded 0.3.0']);
  assert.equal(t.percents.at(-1), 100);
  assert.equal(fs.readFileSync(path.join(t.dir, 'redcolumn-arm64.dmg'), 'utf8'), 'arm64 image');
  assert.equal(fs.existsSync(path.join(t.dir, 'redcolumn-arm64.dmg.part')), false);
  t.u.quitAndInstall(true, true);
  assert.equal(t.quits(), 1);
  assert.equal(t.scripts.length, 1);
  assert.equal(t.scripts[0], INSTALL_SCRIPT);
  assert.deepEqual(t.argv[0], ['4242', path.join(t.dir, 'redcolumn-arm64.dmg'), t.app, path.join(t.dir, 'failed'), '0.3.0', '1']);
  // Quitting afterwards does not start a second script.
  t.u.installOnQuit();
  assert.equal(t.scripts.length, 1);
  t.done();
});

test('installed on quit, the script does not reopen the app', sh, async () => {
  const t = updater();
  await (await t.u.checkForUpdates())!.downloadPromise;
  t.u.installOnQuit();
  assert.equal(t.argv[0]![5], '0');
  assert.equal(t.quits(), 0);
  t.done();
});

test('nothing is installed before a download finishes', sh, async () => {
  const t = updater();
  t.u.quitAndInstall(true, true);
  t.u.installOnQuit();
  assert.deepEqual(t.scripts, []);
  assert.equal(t.quits(), 0);
  t.done();
});

test('the same or an older version is not downloaded', sh, async () => {
  const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': yml('0.2.0') } });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.deepEqual(t.events, ['update-not-available']);
  assert.equal(t.fetched.length, 1);
  t.done();
});

test('a download that does not match its checksum is thrown away and reported', sh, async () => {
  const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': yml('0.3.0'), 'download/v0.3.0/redcolumn-arm64.dmg': 'tampered image' } });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /checksum/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.events, ['update-available 0.3.0', 'error: The download does not match its checksum.']);
  assert.deepEqual(fs.readdirSync(t.dir), []);
  t.u.quitAndInstall(true, true);
  assert.deepEqual(t.scripts, []);
  t.done();
});

test('missing update file, no DMG for this Mac or a failed install of this version: an error, nothing downloaded', sh, async () => {
  const missing = updater({ files: {} });
  assert.equal(await missing.u.checkForUpdates(), null);
  assert.match(missing.events[0]!, /^error: .*404/);
  missing.done();

  const intel = updater({ arch: 'x64', files: { 'latest/download/latest-mac.yml': `version: 0.3.0\nfiles:\n  - url: redcolumn-arm64.dmg\n    sha512: ${ARM}\n` } });
  assert.equal(await intel.u.checkForUpdates(), null);
  assert.match(intel.events[0]!, /no disk image/);
  intel.done();

  const failed = updater({ failed: '0.3.0 mount\n' });
  assert.equal(await failed.u.checkForUpdates(), null);
  assert.match(failed.events[0]!, /failed before/);
  assert.equal(failed.fetched.length, 1);
  failed.done();

  // A failure of an older version does not stop a newer one.
  const older = updater({ failed: '0.2.5 mount\n' });
  await (await older.u.checkForUpdates())!.downloadPromise;
  assert.deepEqual(older.events, ['update-available 0.3.0', 'update-downloaded 0.3.0']);
  older.done();
});

test('a download from an earlier launch is used without downloading again', sh, async () => {
  const t = updater();
  fs.mkdirSync(t.dir);
  fs.writeFileSync(path.join(t.dir, 'redcolumn-arm64.dmg'), 'arm64 image');
  fs.writeFileSync(path.join(t.dir, 'redcolumn-arm64-0.2.9.dmg'), 'stale');
  await (await t.u.checkForUpdates())!.downloadPromise;
  assert.deepEqual(t.events, ['update-available 0.3.0', 'update-downloaded 0.3.0']);
  assert.deepEqual(t.fetched.map((u) => u.split('/').pop()), ['latest-arm64-mac.yml']);
  t.done();
});

test('updates come only from this repository’s releases on GitHub and GitHub’s download hosts', () => {
  const ok = (u: string) => isReleaseUrl(new URL(u));
  assert.equal(ok('https://github.com/ColbyGallagher/redcolumn/releases/download/v0.3.0/redcolumn-arm64.dmg'), true);
  assert.equal(ok('https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sp=r'), true);
  assert.equal(ok('https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/abc'), true);
  // Another repository on GitHub, plain http, another host, a login or port in the address.
  assert.equal(ok('https://github.com/someone-else/redcolumn/releases/download/v9.0.0/redcolumn-arm64.dmg'), false);
  assert.equal(ok('https://github.com/ColbyGallagher/redcolumn-fork/releases/download/v9.0.0/x.dmg'), false);
  assert.equal(ok('http://github.com/ColbyGallagher/redcolumn/releases/download/v0.3.0/x.dmg'), false);
  assert.equal(ok('https://github.com.example/ColbyGallagher/redcolumn/releases/download/v0.3.0/x.dmg'), false);
  assert.equal(ok('https://evil.example/ColbyGallagher/redcolumn/releases/download/v0.3.0/x.dmg'), false);
  assert.equal(ok('https://user@github.com/ColbyGallagher/redcolumn/releases/x'), false);
  assert.equal(ok('https://github.com:8443/ColbyGallagher/redcolumn/releases/x'), false);
});

const ASSET = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/';

test('the updater follows GitHub’s redirects to its download hosts, as GitHub sends them', sh, async () => {
  const t = updater({
    files: {
      'latest/download/latest-arm64-mac.yml': { redirect: 'https://github.com/ColbyGallagher/redcolumn/releases/download/v0.3.0/latest-arm64-mac.yml' },
      'download/v0.3.0/latest-arm64-mac.yml': { redirect: `${ASSET}yml` },
      [`${ASSET}yml`]: yml('0.3.0'),
      'download/v0.3.0/redcolumn-arm64.dmg': { redirect: `${ASSET}dmg` },
      [`${ASSET}dmg`]: 'arm64 image',
    },
  });
  await (await t.u.checkForUpdates())!.downloadPromise;
  assert.deepEqual(t.events, ['update-available 0.3.0', 'update-downloaded 0.3.0']);
  assert.equal(fs.readFileSync(path.join(t.dir, 'redcolumn-arm64.dmg'), 'utf8'), 'arm64 image');
  assert.equal(t.fetched.length, 5);
  t.done();
});

test('a redirect away from the release (another host, another repository, plain http) is refused, nothing downloaded', sh, async () => {
  for (const away of ['https://evil.example/latest-arm64-mac.yml', 'https://github.com/someone-else/redcolumn/releases/download/v0.3.0/latest-arm64-mac.yml', 'http://release-assets.githubusercontent.com/yml']) {
    const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': { redirect: away }, [away]: yml('0.3.0') } });
    assert.equal(await t.u.checkForUpdates(), null);
    assert.deepEqual(t.events, ['error: The update was sent somewhere other than the GitHub release.']);
    // The other address is never asked for.
    assert.deepEqual(t.fetched, ['https://github.com/ColbyGallagher/redcolumn/releases/latest/download/latest-arm64-mac.yml']);
    t.done();
  }
  // The DMG's download is held to the same rule.
  const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': yml('0.3.0'), 'download/v0.3.0/redcolumn-arm64.dmg': { redirect: 'https://evil.example/redcolumn-arm64.dmg' }, 'https://evil.example/redcolumn-arm64.dmg': 'arm64 image' } });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /somewhere other than the GitHub release/);
  assert.equal(t.fetched.includes('https://evil.example/redcolumn-arm64.dmg'), false);
  assert.equal(fs.existsSync(path.join(t.dir, 'redcolumn-arm64.dmg')), false);
  t.done();
});

test('redirects that never end are refused', sh, async () => {
  const loop = 'https://github.com/ColbyGallagher/redcolumn/releases/download/v0.3.0/latest-arm64-mac.yml';
  const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': { redirect: loop }, [loop]: { redirect: loop } } });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.match(t.events[0]!, /too many redirects/);
  // The first request and five redirects.
  assert.equal(t.fetched.length, 6);
  t.done();
});

test('an older version is never installed, even when the release says it is the latest', sh, async () => {
  const t = updater({ current: '0.3.1' });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.deepEqual(t.events, ['update-not-available']);
  assert.equal(t.fetched.length, 1);
  t.done();
});

test('an update file whose version is not the release it came from is refused', sh, async () => {
  // The latest release is 0.2.0 (not newer), but its update file claims 0.3.0.
  const t = updater({
    files: {
      'latest/download/latest-arm64-mac.yml': { redirect: 'https://github.com/ColbyGallagher/redcolumn/releases/download/v0.2.0/latest-arm64-mac.yml' },
      'download/v0.2.0/latest-arm64-mac.yml': yml('0.3.0'),
      'download/v0.3.0/redcolumn-arm64.dmg': 'arm64 image',
    },
  });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.deepEqual(t.events, ['error: The update file does not belong to its release.']);
  assert.equal(t.fetched.length, 2);
  t.done();
});

test('an update file whose version is not a plain x.y.z is not used', () => {
  for (const v of ['1.2.3/../../x', '1.2', '1.2.3-beta.1', '../1.2.3', '1.2.3 ', 'v1.2.3', '1.2.3\0']) assert.equal(parseUpdateInfo(`version: "${v}"
files:
  - url: a-arm64.dmg
    sha512: ${ARM}
`), null, v);
});

test('a download larger than the limit is stopped and thrown away', sh, async () => {
  const t = updater({ maxBytes: 5 });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /larger than any update/);
  await new Promise((r) => setImmediate(r));
  assert.match(t.events.at(-1)!, /larger than any update/);
  assert.equal(fs.existsSync(path.join(t.dir, 'redcolumn-arm64.dmg')), false);
  assert.deepEqual(fs.readdirSync(t.dir), []);
  t.u.quitAndInstall(true, true);
  assert.deepEqual(t.scripts, []);
  t.done();
});
