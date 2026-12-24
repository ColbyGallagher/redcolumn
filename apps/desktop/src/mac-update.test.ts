import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  fetchRelease,
  INSTALL_SCRIPT,
  installArgs,
  installEnv,
  isReleaseUrl,
  macUpdateFile,
  MAX_FEED_BYTES,
  parseUpdateInfo,
  pickDmg,
  readCapped,
  verifySha512,
} from './mac-update.ts';
import { makeTempDir } from './safe.ts';

const tmp = () => makeTempDir('rc-macupd-');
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

/** A release's update file as GitHub serves it: latest/download/<file> redirects to download/v<version>/<file>. */
const feed = (version: string, file = 'latest-arm64-mac.yml', body = yml(version)) => ({
  [`latest/download/${file}`]: { redirect: `https://github.com/ColbyGallagher/redcolumn/releases/download/v${version}/${file}` },
  [`download/v${version}/${file}`]: body,
});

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

test('only url, sha512 and size are read from a file entry; other keys, whatever they are called, are ignored', () => {
  const info = parseUpdateInfo(`version: 0.3.0
files:
  - __proto__: x
    url: a-arm64.dmg
    constructor: y
    sha512: ${ARM}
    toString: z
    size: 7
    isAdmin: 'yes'
`);
  assert.deepEqual(info, { version: '0.3.0', files: [{ url: 'a-arm64.dmg', sha512: ARM, size: 7 }] });
  assert.equal(Object.getPrototypeOf(info!.files[0]), Object.prototype);
  assert.equal(Object.keys(info!.files[0]!).length, 3);
});

test('an update file larger than the feed limit is not read', () => {
  const padding = `# ${'x'.repeat(MAX_FEED_BYTES)}\n`;
  assert.equal(parseUpdateInfo(`${padding}${yml('0.3.0')}`), null);
  assert.notEqual(parseUpdateInfo(yml('0.3.0')), null);
});

test('a response body is read up to a byte limit, whatever its Content-Length says', async () => {
  assert.equal(await readCapped(new Response('hello'), 5), 'hello');
  await assert.rejects(readCapped(new Response('hello!'), 5), /too large/);
  // A declared length over the limit is refused before the body is read.
  const declared = new Response('hi', { headers: { 'content-length': '999999' } });
  await assert.rejects(readCapped(declared, 5), /too large/);
  assert.equal(declared.bodyUsed, true, 'the body is cancelled');
  // No Content-Length (chunked): counted as it streams, and the stream is stopped.
  let pulls = 0;
  const endless = new Response(
    new ReadableStream({
      pull(c) {
        pulls++;
        c.enqueue(new TextEncoder().encode('0123456789'));
      },
    }),
  );
  await assert.rejects(readCapped(endless, 25), /too large/);
  assert.ok(pulls < 10, 'an endless body is not read to the end');
});

test('only a download/ address names the release version; a longer or shorter prefix does not', async () => {
  const ok = async (url: string) => new Response('x', { status: 200 });
  const tagOf = async (url: string) => (await fetchRelease(ok as unknown as typeof fetch, url)).tag;
  const base = 'https://github.com/ColbyGallagher/redcolumn/releases/';
  assert.equal(await tagOf(`${base}download/v1.2.3/a.yml`), '1.2.3');
  // Nine characters before "v1.2.3/" that are not "download/" used to be sliced off all the same.
  assert.equal(await tagOf(`${base}xxxxxxxxxv1.2.3/a.yml`), null);
  assert.equal(await tagOf(`${base}latest/download/a.yml`), null);
  // Straight to a release-asset host: no tag.
  assert.equal(await tagOf('https://release-assets.githubusercontent.com/github-production-release-asset/1/v1.2.3/a'), null);
});

test('only a download/ address names the release version when a redirect gets there', async () => {
  const base = 'https://github.com/ColbyGallagher/redcolumn/releases/';
  const hops: Record<string, string> = { [`${base}latest/download/a.yml`]: `${base}xxxxxxxxxv9.9.9/a.yml` };
  const f = (async (url: string) => (hops[url] ? new Response(null, { status: 302, headers: { location: hops[url] } }) : new Response('x'))) as unknown as typeof fetch;
  assert.equal((await fetchRelease(f, `${base}latest/download/a.yml`)).tag, null);
});

test('the update runs with a fixed PATH and keeps only TMPDIR', () => {
  // unsafe-ok: test data, a hostile PATH that must be replaced; nothing is created there
  assert.deepEqual(installEnv({ PATH: '/tmp/evil:/usr/bin', TMPDIR: '/var/folders/x/T/', HOME: '/Users/a', DYLD_INSERT_LIBRARIES: '/x' }), {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: '/var/folders/x/T/',
  });
  // unsafe-ok: test data, a hostile PATH that must be replaced; nothing is created there
  assert.deepEqual(installEnv({ PATH: '/tmp/evil' }), { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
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
  for (const file of ['..', '.', '.hidden.dmg', 'a..dmg', '']) assert.throws(() => downloadUrl('0.3.0', file), undefined, file);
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
function runInstall(opts: { mountFails?: boolean; relaunch?: boolean; codesignFails?: boolean; symlinkApp?: boolean; neverExits?: boolean } = {}) {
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
  ${
    opts.symlinkApp
      ? `mkdir -p "$2/elsewhere/Contents" && echo new > "$2/elsewhere/Contents/which" && ln -s elsewhere "$2/${BUNDLE_NAME}"`
      : `mkdir -p "$2/${BUNDLE_NAME}/Contents" && echo new > "$2/${BUNDLE_NAME}/Contents/which"`
  }
fi
if [ "$1" = detach ]; then rm -rf "$2/${BUNDLE_NAME}" "$2/elsewhere"; fi
exit 0`,
  );
  stub('ditto', 'cp -R "$1" "$2"');
  stub('xattr', 'echo "xattr $*" >> "$LOG"');
  stub('codesign', `echo "codesign $*" >> "$LOG"; exit ${opts.codesignFails ? 1 : 0}`);
  stub('open', 'echo "open $*" >> "$LOG"');
  // A process that has already exited: the script does not wait. Or one that never exits: the
  // script is given a one-second limit (a seventh argument) and gives up.
  const done = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' });
  const sleeper = opts.neverExits ? spawn('sleep', ['60'], { stdio: 'ignore' }) : null;
  const pid = sleeper ? sleeper.pid! : Number(done.stdout.trim());
  const failed = path.join(data, 'failed');
  const script = path.join(data, 'install.sh');
  fs.writeFileSync(script, INSTALL_SCRIPT);
  const args = installArgs({ pid, dmg, app, failedFile: failed, version: '0.3.0', relaunch: opts.relaunch ?? true });
  if (sleeper) args.push('1');
  const result = spawnSync('/bin/sh', [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, TMPDIR: root } });
  sleeper?.kill();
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

test('the install script swaps in the new app, checks its signature first and opens it again', sh, () => {
  const r = runInstall();
  assert.equal(r.status, 0);
  assert.equal(r.pwned, false);
  assert.equal(r.which, 'new\n');
  assert.deepEqual(r.leftovers, [], 'no staged or old copy is left beside the app');
  assert.equal(r.failed, null);
  assert.equal(r.dmgKept, false, 'the downloaded image is deleted');
  assert.match(r.log, /^hdiutil attach$/m);
  assert.match(r.log, /^hdiutil detach$/m);
  assert.match(r.log, /^codesign --verify --deep --strict .*\.redcolumn-update-\d+\.app$/m);
  assert.doesNotMatch(r.log, /^xattr /m, 'quarantine is left as macOS set it');
  assert.ok(r.log.trimEnd().endsWith(`open ${r.app}`));
});

test('a staged app whose signature does not verify is not swapped in: the old app stays and the failure is noted', sh, () => {
  const r = runInstall({ codesignFails: true });
  assert.equal(r.status, 1);
  assert.equal(r.which, 'old');
  assert.deepEqual(r.leftovers, [], 'the staged copy is removed');
  assert.equal(r.failed, '0.3.0 verify the signature\n');
  assert.equal(r.dmgKept, true);
  assert.match(r.log, /^codesign /m);
  assert.ok(r.log.trimEnd().endsWith(`open ${r.app}`), 'the old app is opened again');
});

test('a symlink named like the app inside the disk image is not installed', sh, () => {
  const r = runInstall({ symlinkApp: true });
  assert.equal(r.status, 1);
  assert.equal(r.which, 'old');
  assert.equal(r.failed, '0.3.0 find the app in the disk image\n');
  assert.doesNotMatch(r.log, /^codesign /m);
});

test('if the app never quits the script gives up without touching anything', sh, () => {
  const r = runInstall({ neverExits: true });
  assert.equal(r.status, 0);
  assert.equal(r.which, 'old');
  assert.equal(r.failed, null);
  assert.equal(r.log, '', 'nothing was mounted');
  assert.equal(r.dmgKept, true);
  assert.deepEqual(r.leftovers, []);
});

test('the install script clears a staged or old copy left by an earlier run, and mounts without reading input', () => {
  const clear = INSTALL_SCRIPT.indexOf('rm -rf "$STAGE" "$OLD"');
  assert.ok(clear > 0 && clear < INSTALL_SCRIPT.indexOf('ditto "$NEW"'), 'removed before ditto');
  assert.match(INSTALL_SCRIPT, /hdiutil attach [^\n]*<\/dev\/null/);
  assert.ok(INSTALL_SCRIPT.indexOf('codesign --verify --deep --strict "$STAGE"') < INSTALL_SCRIPT.indexOf('mv "$APP" "$OLD"'), 'verified before the old app is moved');
  assert.ok(!INSTALL_SCRIPT.includes('xattr'));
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
type Served = string | number | { redirect: string } | { stall: true } | { length: number; body: string };
function updater(opts: { maxBytes?: number; idleMs?: number; files?: Record<string, Served>; failed?: string; arch?: string; current?: string } = {}) {
  const root = tmp();
  const app = path.join(root, BUNDLE_NAME);
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  const dir = path.join(root, 'pending-update');
  if (opts.failed) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'failed'), opts.failed);
  }
  const files: Record<string, Served> = opts.files ?? {
    ...feed('0.3.0'),
    'download/v0.3.0/redcolumn-arm64.dmg': 'arm64 image',
  };
  const fetched: string[] = [];
  const responses: Response[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    fetched.push(url);
    const body = files[url] ?? files[url.replace('https://github.com/ColbyGallagher/redcolumn/releases/', '')];
    const respond = (r: Response) => {
      responses.push(r);
      return r;
    };
    if (body && typeof body === 'object' && 'redirect' in body) {
      // The updater follows redirects itself, so it can check where each one goes.
      assert.equal(init?.redirect, 'manual');
      return respond(new Response(null, { status: 302, headers: { location: body.redirect } }));
    }
    // A body that starts and then never sends anything more.
    if (body && typeof body === 'object' && 'stall' in body) return respond(new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(3)) }), { status: 200 }));
    // A Content-Length that says more than the body: the limit must stop it before it is read.
    if (body && typeof body === 'object') return respond(new Response(body.body, { status: 200, headers: { 'content-length': String(body.length) } }));
    if (typeof body === 'string') return respond(new Response(body, { status: 200, headers: { 'content-length': String(Buffer.byteLength(body)) } }));
    return respond(new Response('Not Found', { status: typeof body === 'number' ? body : 404 }));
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
    idleMs: opts.idleMs,
  });
  const events: string[] = [];
  for (const e of ['update-available', 'update-not-available', 'update-downloaded', 'error']) u.on(e, (info?: { version?: string } | Error) => events.push(info instanceof Error ? `error: ${info.message}` : info?.version ? `${e} ${info.version}` : e));
  const percents: number[] = [];
  u.on('download-progress', (p: { percent: number }) => percents.push(p.percent));
  return { u, root, app, dir, events, percents, fetched, responses, scripts, argv, quits: () => quits, done: () => fs.rmSync(root, { recursive: true, force: true }) };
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
  const t = updater({ files: feed('0.2.0') });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.deepEqual(t.events, ['update-not-available']);
  assert.equal(t.fetched.length, 2, 'the redirect and the update file');
  t.done();
});

test('a download that does not match its checksum is thrown away and reported', sh, async () => {
  const t = updater({ files: { ...feed('0.3.0'), 'download/v0.3.0/redcolumn-arm64.dmg': 'tampered image' } });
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
  assert.equal(missing.responses[0]!.bodyUsed, true, 'the body of the error page is cancelled, not left open');
  missing.done();

  const intel = updater({ arch: 'x64', files: feed('0.3.0', 'latest-mac.yml', `version: 0.3.0\nfiles:\n  - url: redcolumn-arm64.dmg\n    sha512: ${ARM}\n`) });
  assert.equal(await intel.u.checkForUpdates(), null);
  assert.match(intel.events[0]!, /no disk image/);
  intel.done();

  const failed = updater({ failed: '0.3.0 mount\n' });
  assert.equal(await failed.u.checkForUpdates(), null);
  assert.match(failed.events[0]!, /failed before/);
  assert.equal(failed.fetched.length, 2, 'only the update file is fetched');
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
  assert.deepEqual(t.fetched.map((u) => u.split('/').pop()), ['latest-arm64-mac.yml', 'latest-arm64-mac.yml']);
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
  const t = updater({ files: { ...feed('0.3.0'), 'download/v0.3.0/redcolumn-arm64.dmg': { redirect: 'https://evil.example/redcolumn-arm64.dmg' }, 'https://evil.example/redcolumn-arm64.dmg': 'arm64 image' } });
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
  assert.equal(t.fetched.length, 2);
  t.done();
});

test('an update file that did not come through a release download address is refused', sh, async () => {
  // Sent straight to a release-asset host: nothing names the release it belongs to.
  const t = updater({ files: { 'latest/download/latest-arm64-mac.yml': { redirect: `${ASSET}yml` }, [`${ASSET}yml`]: yml('0.3.0') } });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.deepEqual(t.events, ['error: The update file does not belong to its release.']);
  // Served from the address itself, with no redirect at all.
  const direct = updater({ files: { 'latest/download/latest-arm64-mac.yml': yml('0.3.0') } });
  assert.equal(await direct.u.checkForUpdates(), null);
  assert.deepEqual(direct.events, ['error: The update file does not belong to its release.']);
  t.done();
  direct.done();
});

test('an update file larger than the feed limit is refused without being read to the end', sh, async () => {
  const t = updater({ files: feed('0.3.0', 'latest-arm64-mac.yml', `${yml('0.3.0')}# ${'x'.repeat(MAX_FEED_BYTES)}\n`) });
  assert.equal(await t.u.checkForUpdates(), null);
  assert.match(t.events[0]!, /^error: .*too large/);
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

/** The update file without sizes, so only the response itself can say how big the DMG is. */
const ymlNoSize = (version: string) => yml(version).replace(/ {4}size: \d+\n/g, '');

test('a download that turns out larger than the limit is stopped and thrown away', sh, async () => {
  // No size in the update file; the response has no Content-Length we can believe either.
  const t = updater({ maxBytes: 5, files: { ...feed('0.3.0', 'latest-arm64-mac.yml', ymlNoSize('0.3.0')), 'download/v0.3.0/redcolumn-arm64.dmg': { length: 0, body: 'arm64 image' } } });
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

test('a Content-Length over the limit is refused before a byte is read', sh, async () => {
  const t = updater({ maxBytes: 5, files: { ...feed('0.3.0', 'latest-arm64-mac.yml', ymlNoSize('0.3.0')), 'download/v0.3.0/redcolumn-arm64.dmg': { length: 6, body: 'arm64 image' } } });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /larger than any update/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(t.percents, [], 'no progress: the body was never read');
  assert.equal(t.responses.at(-1)!.bodyUsed, true, 'and it was cancelled');
  assert.deepEqual(fs.readdirSync(t.dir), []);
  t.done();
});

test('a size over the limit in the update file is refused before anything is downloaded', sh, async () => {
  const t = updater({ maxBytes: 5 });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /larger than any update/);
  assert.equal(t.fetched.some((u) => u.endsWith('.dmg')), false, 'the disk image is never asked for');
  t.done();
});

test('a download that stops sending is given up on', sh, async () => {
  const t = updater({ idleMs: 50, files: { ...feed('0.3.0'), 'download/v0.3.0/redcolumn-arm64.dmg': { stall: true } } });
  const result = await t.u.checkForUpdates();
  await assert.rejects(result!.downloadPromise as Promise<unknown>, /stalled/);
  await new Promise((r) => setImmediate(r));
  assert.match(t.events.at(-1)!, /stalled/);
  assert.deepEqual(fs.readdirSync(t.dir), [], 'the partial file is removed');
  t.done();
});

test('the download folder is private to the user, even when it already existed with wider permissions', sh, async () => {
  const t = updater();
  fs.mkdirSync(t.dir, { mode: 0o755 });
  fs.chmodSync(t.dir, 0o755);
  await (await t.u.checkForUpdates())!.downloadPromise;
  assert.equal(fs.statSync(t.dir).mode & 0o777, 0o700);
  t.done();
});

test('a disk image changed after it was downloaded is not installed', sh, async () => {
  const t = updater();
  await (await t.u.checkForUpdates())!.downloadPromise;
  const dmg = path.join(t.dir, 'redcolumn-arm64.dmg');
  fs.writeFileSync(dmg, 'swapped for another image');
  t.u.quitAndInstall(true, true);
  assert.deepEqual(t.scripts, []);
  assert.equal(t.quits(), 0, 'the app is not quit for an install that will not happen');
  assert.equal(fs.existsSync(dmg), false);
  assert.match(t.events.at(-1)!, /^error: .*checksum/);
  t.done();
});

test('if the download folder has gone, quitting does not throw and nothing is installed', sh, async () => {
  const t = updater();
  await (await t.u.checkForUpdates())!.downloadPromise;
  fs.rmSync(t.dir, { recursive: true });
  assert.doesNotThrow(() => t.u.installOnQuit());
  assert.doesNotThrow(() => t.u.quitAndInstall(true, true));
  assert.deepEqual(t.scripts, []);
  t.done();
});
