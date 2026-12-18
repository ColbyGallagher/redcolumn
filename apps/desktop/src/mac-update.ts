import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isNewer } from './version';

/**
 * The Mac app updates itself without Squirrel.Mac, which needs a Developer ID: it reads the
 * release's update file (written by electron-builder), downloads the DMG for its architecture,
 * checks the DMG's SHA-512 against that file and, once the app has quit, a small shell script
 * copies the new app over the old one and opens it again. Anything that goes wrong leaves the
 * person with the release page, as before.
 */

export const RELEASES = 'https://github.com/ColbyGallagher/redcolumn/releases';
/**
 * Where updates may come from: the release pages of this repository on github.com, and the hosts
 * GitHub sends release downloads on to. A redirect anywhere else is refused, so a hijacked
 * redirect cannot hand the app an update file and DMG from another server.
 */
const RELEASE_PATH = `${new URL(RELEASES).pathname}/`;
export const RELEASE_ASSET_HOSTS: readonly string[] = ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'];
const MAX_REDIRECTS = 5;
/** A disk image larger than this is refused while it downloads, whatever the update file says. */
const MAX_DMG_BYTES = 2 * 1024 ** 3;

/** Whether an update may be fetched from `url`: https, no login or port, this repository's releases or GitHub's download hosts. */
export function isReleaseUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (url.hostname === 'github.com') return url.pathname.startsWith(RELEASE_PATH);
  return RELEASE_ASSET_HOSTS.includes(url.hostname);
}

/**
 * Fetches a release file, following redirects only to release addresses (isReleaseUrl). Also gives
 * the version of the release a redirect named (…/releases/download/v1.2.3/…), or null.
 */
export async function fetchRelease(fetchFn: typeof fetch, url: string, init: RequestInit = {}): Promise<{ res: Response; tag: string | null }> {
  let at = new URL(url);
  let tag: string | null = null;
  for (let hop = 0; ; hop++) {
    if (!isReleaseUrl(at)) throw new Error('The update was sent somewhere other than the GitHub release.');
    if (at.hostname === 'github.com') tag = /^v(\d+\.\d+\.\d+)\//.exec(at.pathname.slice(`${RELEASE_PATH}download/`.length))?.[1] ?? tag;
    const res = await fetchFn(at.href, { ...init, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(res.status)) return { res, tag };
    const location = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!location || hop >= MAX_REDIRECTS) throw new Error('The update could not be downloaded (too many redirects).');
    at = new URL(location, at);
  }
}

/** The bundle's name in the DMG (productName in electron-builder.yml). */
export const BUNDLE_NAME = 'redcolumn.app';

/**
 * The update file for this Mac. The two DMGs are built by separate electron-builder runs, so each
 * writes its own: the arm64 run is given the channel latest-arm64 (package:mac), which
 * electron-builder names latest-arm64-mac.yml; the x64 run keeps latest-mac.yml.
 */
export function macUpdateFile(arch: string): string {
  return arch === 'arm64' ? 'latest-arm64-mac.yml' : 'latest-mac.yml';
}

export interface UpdateFile {
  url: string;
  /** Base64, as electron-builder writes it. */
  sha512: string;
  size?: number;
}

export interface UpdateInfo {
  version: string;
  files: UpdateFile[];
}

const unquote = (value: string) => {
  const v = value.trim();
  return v.length >= 2 && ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) ? v.slice(1, -1) : v;
};

/**
 * Reads electron-builder's update file (latest-mac.yml): its version and its `files` list. Only
 * the shape electron-builder writes is understood (top-level keys, and a list of flat maps under
 * `files`); anything else is skipped. Null when there is no version.
 */
export function parseUpdateInfo(text: string): UpdateInfo | null {
  let version = '';
  const raw: Record<string, string>[] = [];
  let inFiles = false;
  let current: Record<string, string> | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const top = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (top) {
      inFiles = top[1] === 'files' && !top[2]!.trim();
      if (top[1] === 'version') version = unquote(top[2]!);
      current = null;
      continue;
    }
    if (!inFiles) continue;
    const item = /^\s+-\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (item) {
      current = { [item[1]!]: unquote(item[2]!) };
      raw.push(current);
      continue;
    }
    const field = /^\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (field && current) current[field[1]!] = unquote(field[2]!);
  }
  // The version goes into a download address and a file name: only a plain x.y.z is accepted.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const files: UpdateFile[] = [];
  for (const f of raw) {
    if (!f.url || !f.sha512) continue;
    const size = Number(f.size);
    files.push(Number.isFinite(size) && size > 0 ? { url: f.url, sha512: f.sha512, size } : { url: f.url, sha512: f.sha512 });
  }
  return { version, files };
}

/** A SHA-512 in base64: 64 bytes. */
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

/**
 * The DMG to install on this Mac: a plain file name (it is joined to the release's download URL)
 * with a well-formed checksum, named for this architecture or universal. Null when there is none:
 * an Intel build on Apple Silicon, or the other way round, is never installed.
 */
export function pickDmg(info: UpdateInfo, arch: string): UpdateFile | null {
  return (
    info.files.find((f) => /^[A-Za-z0-9._-]+\.dmg$/i.test(f.url) && !f.url.startsWith('.') && SHA512_BASE64.test(f.sha512) && (f.url.includes(`-${arch}.`) || f.url.includes('-universal.'))) ?? null
  );
}

/** Where a release file is downloaded from. Only plain versions are accepted. */
export function downloadUrl(version: string, file: string): string {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[A-Za-z0-9._-]+$/.test(file)) throw new Error('That update cannot be downloaded.');
  return `${RELEASES}/download/v${version}/${file}`;
}

export async function fileSha512(file: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('base64');
}

/** Whether the file's SHA-512 is `expected` (base64). */
export async function verifySha512(file: string, expected: string): Promise<boolean> {
  if (!SHA512_BASE64.test(expected)) return false;
  const want = Buffer.from(expected, 'base64');
  const actual = Buffer.from(await fileSha512(file), 'base64');
  return actual.length === want.length && timingSafeEqual(actual, want);
}

/** The .app bundle an executable runs from (…/redcolumn.app/Contents/MacOS/redcolumn), or null. */
export function bundlePath(execPath: string): string | null {
  return /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)?.[1] ?? null;
}

/**
 * Why the running app cannot be replaced in place, or null when it can. An app opened from the DMG,
 * or one macOS runs from a randomised read-only copy (App Translocation, for an app that was never
 * moved out of Downloads), must be moved to Applications first.
 */
export async function cannotReplace(app: string | null): Promise<string | null> {
  if (!app) return 'The app is not running from an app bundle.';
  if (app.startsWith('/Volumes/') || app.includes('/AppTranslocation/')) return 'The app is not in a folder it can be updated in.';
  try {
    await fs.access(path.dirname(app), fs.constants.W_OK);
    await fs.access(app, fs.constants.W_OK);
  } catch {
    return 'The app’s folder cannot be written to.';
  }
  return null;
}

export interface InstallScript {
  /** The app's process id: nothing is touched until it has exited. */
  pid: number;
  dmg: string;
  /** The installed bundle to replace. */
  app: string;
  /** Where a failure is written ("<version> <step>"), so the next launch offers the release page instead. */
  failedFile: string;
  version: string;
  /** Open the app again afterwards (Restart to update), or not (installed on quit). */
  relaunch: boolean;
}

/**
 * The script that installs the update after the app quits: wait for the process to exit, mount the
 * DMG read-only, copy the new bundle next to the old one, clear quarantine, swap the two with
 * renames (the old one comes back if the swap fails), and open it again. The text is fixed: the
 * values reach it as arguments (installArgs), never as part of the script, so no path or version
 * can be read as shell code.
 */
export const INSTALL_SCRIPT = `#!/bin/sh
# Installs a downloaded redcolumn update once the app has quit (apps/desktop/src/mac-update.ts).
# Arguments: process id, disk image, installed app, failure note, version, relaunch (1 or 0).
PID=$1
DMG=$2
APP=$3
FAILED=$4
VERSION=$5
RELAUNCH=$6
MNT=''
STAGE=''
fail() {
  printf '%s %s\\n' "$VERSION" "$1" > "$FAILED"
  if [ -n "$MNT" ]; then hdiutil detach "$MNT" -quiet -force >/dev/null 2>&1; rmdir "$MNT" 2>/dev/null; fi
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
  if [ "$RELAUNCH" = 1 ] && [ -d "$APP" ]; then open "$APP"; fi
  exit 1
}
while kill -0 "$PID" 2>/dev/null; do sleep 1; done
MNT=$(mktemp -d "\${TMPDIR:-/tmp}/redcolumn-update.XXXXXX") || fail 'mount'
hdiutil attach -nobrowse -noautoopen -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1 || fail 'mount'
NEW="$MNT/${BUNDLE_NAME}"
[ -d "$NEW" ] || fail 'find the app in the disk image'
DIR=$(dirname "$APP")
STAGE="$DIR/.redcolumn-update-$$.app"
ditto "$NEW" "$STAGE" || fail 'copy'
hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || hdiutil detach "$MNT" -quiet -force >/dev/null 2>&1
rmdir "$MNT" 2>/dev/null
MNT=''
xattr -dr com.apple.quarantine "$STAGE" 2>/dev/null
OLD="$DIR/.redcolumn-old-$$.app"
mv "$APP" "$OLD" || fail 'move the old version aside'
if ! mv "$STAGE" "$APP"; then
  mv "$OLD" "$APP"
  fail 'move the new version in'
fi
STAGE=''
rm -rf "$OLD"
rm -f "$DMG" "$FAILED"
if [ "$RELAUNCH" = 1 ]; then open "$APP"; fi
exit 0
`;

/** The arguments INSTALL_SCRIPT is run with (an argument array: no shell parses them). */
export function installArgs(s: InstallScript): string[] {
  if (!Number.isInteger(s.pid) || s.pid <= 0) throw new Error('Not a process id.');
  for (const v of [s.dmg, s.app, s.failedFile]) if (!path.isAbsolute(v)) throw new Error('Not an absolute path.');
  return [String(s.pid), s.dmg, s.app, s.failedFile, s.version, s.relaunch ? '1' : '0'];
}

export interface MacUpdaterOptions {
  current: string;
  arch: string;
  /** process.execPath: the bundle to replace is found from it. */
  execPath: string;
  pid: number;
  /** Where the DMG, the script and the failure note are kept. */
  dir: string;
  fetch?: typeof fetch;
  /** Runs the install script (a file, with its arguments) detached, so it outlives the app. */
  runScript?: (script: string, args: string[]) => void;
  /** The most a download may be (default 2 GiB). */
  maxBytes?: number;
  /** Quits the app (Restart to update). */
  quit: () => void;
}

interface Ready {
  version: string;
  dmg: string;
  app: string;
}

type CheckResult = { cancellationToken: { cancel(): void }; downloadPromise: Promise<unknown> } | null;

/**
 * The Mac's stand-in for electron-updater's AppUpdater (NativeUpdater in update-service.ts): the
 * same events and the same check-starts-a-download behaviour, so UpdateService treats both alike.
 * Every failure is an `error` event; UpdateService then offers the release page.
 */
export class MacUpdater extends EventEmitter {
  private readonly opts: MacUpdaterOptions;
  private running: { result: CheckResult } | null = null;
  private ready: Ready | null = null;
  private scriptStarted = false;

  constructor(opts: MacUpdaterOptions) {
    super();
    this.opts = opts;
  }

  get failedFile() {
    return path.join(this.opts.dir, 'failed');
  }

  async checkForUpdates(): Promise<CheckResult> {
    if (this.running) return this.running.result;
    try {
      const info = await this.readInfo();
      if (!isNewer(info.version, this.opts.current)) {
        this.emit('update-not-available');
        return null;
      }
      const file = pickDmg(info, this.opts.arch);
      if (!file) throw new Error('The release has no disk image for this Mac.');
      if (await this.failedBefore(info.version)) throw new Error('Installing this version failed before.');
      const app = bundlePath(this.opts.execPath);
      const why = await cannotReplace(app);
      if (why) throw new Error(why);
      this.emit('update-available', { version: info.version });
      return this.download(info.version, file, app!);
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      return null;
    }
  }

  /** Restart to update: start the install script, then quit. */
  quitAndInstall(_isSilent: boolean, isForceRunAfter: boolean): void {
    if (!this.startScript(isForceRunAfter)) return;
    this.opts.quit();
  }

  /** The app is quitting with an update downloaded: install it, without opening it again. */
  installOnQuit(): void {
    this.startScript(false);
  }

  private startScript(relaunch: boolean): boolean {
    const ready = this.ready;
    if (!ready || this.scriptStarted) return false;
    const file = path.join(this.opts.dir, 'install.sh');
    const args = installArgs({ pid: this.opts.pid, dmg: ready.dmg, app: ready.app, failedFile: this.failedFile, version: ready.version, relaunch });
    writeFileSync(file, INSTALL_SCRIPT, { mode: 0o700 });
    (this.opts.runScript ?? runDetached)(file, args);
    this.scriptStarted = true;
    return true;
  }

  private async readInfo(): Promise<UpdateInfo> {
    const { res, tag } = await fetchRelease(this.opts.fetch ?? fetch, `${RELEASES}/latest/download/${macUpdateFile(this.opts.arch)}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`The release has no update file (${res.status}).`);
    const info = parseUpdateInfo(await res.text());
    if (!info) throw new Error('The update file could not be read.');
    // The update file must be the one of the release it came from, not an older or other one.
    if (tag && tag !== info.version) throw new Error('The update file does not belong to its release.');
    return info;
  }

  private async failedBefore(version: string): Promise<boolean> {
    try {
      return (await fs.readFile(this.failedFile, 'utf8')).split(' ')[0] === version;
    } catch {
      return false;
    }
  }

  private download(version: string, file: UpdateFile, app: string): CheckResult {
    const controller = new AbortController();
    const dmg = path.join(this.opts.dir, file.url);
    const promise = (async () => {
      await fs.mkdir(this.opts.dir, { recursive: true });
      // An earlier launch may have downloaded it already.
      const have = await verifySha512(dmg, file.sha512).catch(() => false);
      if (!have) {
        await this.removeOldDownloads(file.url);
        const partial = `${dmg}.part`;
        const { res } = await fetchRelease(this.opts.fetch ?? fetch, downloadUrl(version, file.url), { signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(`The download failed (${res.status}).`);
        const total = Number(res.headers.get('content-length')) || file.size || 0;
        let received = 0;
        let shown = -1;
        const progress = new Transform({
          transform: (chunk: Buffer, _enc, done) => {
            received += chunk.length;
            if (received > (this.opts.maxBytes ?? MAX_DMG_BYTES)) return done(new Error('The download is larger than any update.'));
            const percent = total ? Math.min(100, Math.floor((received / total) * 100)) : 0;
            if (percent !== shown) {
              shown = percent;
              this.emit('download-progress', { percent });
            }
            done(null, chunk);
          },
        });
        try {
          await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>), progress, createWriteStream(partial), { signal: controller.signal });
        } catch (err) {
          await fs.rm(partial, { force: true });
          throw err;
        }
        if (!(await verifySha512(partial, file.sha512))) {
          await fs.rm(partial, { force: true });
          throw new Error('The download does not match its checksum.');
        }
        await fs.rename(partial, dmg);
      }
      this.ready = { version, dmg, app };
      this.emit('update-downloaded', { version });
    })();
    const result: CheckResult = { cancellationToken: { cancel: () => controller.abort() }, downloadPromise: promise };
    const running = { result };
    this.running = running;
    promise.then(
      () => undefined,
      (err: unknown) => {
        // A cancelled download is UpdateService starting over, not a failure to report.
        if (!controller.signal.aborted) this.emit('error', err instanceof Error ? err : new Error(String(err)));
      },
    ).finally(() => {
      if (this.running === running) this.running = null;
    });
    return result;
  }

  private async removeOldDownloads(keep: string) {
    const names = await fs.readdir(this.opts.dir).catch(() => [] as string[]);
    await Promise.all(names.filter((n) => /\.dmg(\.part)?$/i.test(n) && n !== keep).map((n) => fs.rm(path.join(this.opts.dir, n), { force: true })));
  }
}

function runDetached(script: string, args: string[]) {
  const child = spawn('/bin/sh', [script, ...args], { detached: true, stdio: 'ignore' });
  child.on('error', () => undefined);
  child.unref();
}
