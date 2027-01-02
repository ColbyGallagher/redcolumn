import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { MacUpdater } from './mac-update';
import { UpdateService, canSelfUpdate, canSelfUpdateMac, updateChannel, type NativeUpdater, type UpdateServiceOptions } from './update-service';

/** The repository whose releases carry the installer. */
const RELEASES_API = 'https://api.github.com/repos/ColbyGallagher/redcolumn/releases/latest';
const RELEASE_PAGE_PREFIX = 'https://github.com/ColbyGallagher/redcolumn/releases/';

/**
 * Asks GitHub for the newest published release. Releases marked draft or pre-release are not
 * returned by this endpoint.
 */
async function fetchLatest(): Promise<{ tag: string; url: string; body?: string } | null> {
  try {
    const res = await fetch(RELEASES_API, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': `redcolumn/${app.getVersion()}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const release = (await res.json()) as { tag_name?: unknown; html_url?: unknown; body?: unknown };
    const tag = typeof release.tag_name === 'string' ? release.tag_name : '';
    const url = typeof release.html_url === 'string' && release.html_url.startsWith(RELEASE_PAGE_PREFIX) ? release.html_url : null;
    const body = typeof release.body === 'string' && release.body.trim() ? release.body : undefined;
    return tag && url ? { tag, url, ...(body ? { body } : {}) } : null;
  } catch {
    return null;
  }
}

/**
 * The installed Windows app updates itself: electron-updater reads latest.yml from the newest
 * GitHub release, downloads the installer in the background, checks its SHA-512 against that file
 * and waits until the person clicks Restart to update (it never installs on quit by itself). The
 * Mac app is not signed with a Developer ID, so Squirrel.Mac cannot update it; it uses MacUpdater
 * (mac-update.ts) instead, which falls back to the release page whenever it cannot install. A build
 * run from source only tells the person, who opens the release page.
 *
 * Windows on Arm updates itself from latest-arm64.yml instead (see updateChannel). The NSIS
 * updater does not look at the architecture, so it must never read latest.yml: that describes the
 * x64 installer and would replace the native arm64 install with the x64 build.
 */
function nativeUpdater(): NativeUpdater | null {
  if (!canSelfUpdate({ packaged: app.isPackaged, platform: process.platform, arch: process.arch })) return null;
  const channel = updateChannel(process.arch);
  if (channel) autoUpdater.channel = channel;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  // Keep this false: with it on, a release that lacks latest-arm64.yml makes electron-updater fall
  // back to latest.yml, which is the x64 installer. Off, the check fails and nothing is replaced.
  autoUpdater.allowPrerelease = false;
  // Setting a channel turns this on, so it is set after.
  autoUpdater.allowDowngrade = false;
  return autoUpdater;
}

/** The Mac's own updater, kept in the app's data folder (the DMG, the install script, a failure note). */
function macUpdater(): MacUpdater | null {
  if (!canSelfUpdateMac({ packaged: app.isPackaged, platform: process.platform, arch: process.arch })) return null;
  return new MacUpdater({
    current: app.getVersion(),
    arch: process.arch,
    execPath: process.execPath,
    pid: process.pid,
    dir: path.join(app.getPath('userData'), 'pending-update'),
    quit: () => app.quit(),
  });
}

/**
 * For the e2e suite alone: electron-updater does nothing in a run from source, so a test is handed
 * something to stand in for it, which starts no installer and only counts.
 */
function standInUpdater(): NativeUpdater | null {
  if (app.isPackaged || process.env.RECOLUMN_E2E !== '1' || process.env.RECOLUMN_E2E_UPDATER !== '1') return null;
  const events = new EventEmitter();
  const native = Object.assign(events, {
    autoInstallOnAppQuit: false,
    installs: 0,
    /** As where the downloaded installer is gone. */
    missing: false,
    checkForUpdates: async () => null,
    quitAndInstall: () => {
      if (native.missing) events.emit('error', new Error('No installer.'));
      else native.installs++;
    },
  });
  Object.assign(globalThis, { __rcUpdater: native });
  return native;
}

export function createUpdater(hasUnsavedChanges: () => boolean, beforeInstall?: UpdateServiceOptions['beforeInstall']): UpdateService {
  const mac = macUpdater();
  return new UpdateService({ current: app.getVersion(), native: mac ?? standInUpdater() ?? nativeUpdater(), releasePageOnError: mac !== null, fetchLatest, hasUnsavedChanges, beforeInstall });
}
