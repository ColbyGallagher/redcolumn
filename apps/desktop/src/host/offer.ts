// Whether this run of the app offers hosting at all, and from which folders (plan 3.2). No Electron
// imports, so it runs under node --test. Where it answers `null`, there is no `window.redcolumn.host`
// and the app does exactly what it did before hosting.
import path from 'node:path';
import { isPinnableHost } from '../pins';

/**
 * The build flag. Off until hosting is ready to release (backups first), so an installed app never
 * offers it, whatever its environment says. A development run is switched on separately below.
 */
export const HOSTING_IN_BUILD = false;

export interface HostFolders {
  /** resources/host, as scripts/build-host.mjs makes it. */
  hostDir: string;
  nodePath: string;
  /** Where `redcolumn-host` goes. */
  localAppData: string;
  /** Development only: PostgreSQL programs to use instead of downloading the package. */
  pgBinDir: string | null;
  /** Development only: listen on the network, which there is no firewall step for yet (plan 4.8). */
  listen?: true;
  /** Development only: the one address to give out, so a test can join without listening on the network. */
  testAddress?: string;
  /** Development only: the first port the server tries, so that a test keeps off the one a real host uses. */
  serverPort?: number;
}

export interface OfferInput {
  platform: NodeJS.Platform;
  arch: string;
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  /** process.resourcesPath, for a packaged app. */
  resourcesPath: string;
  /** The folder of the compiled main process (dist), for a development run. */
  appDir: string;
  exists: (file: string) => boolean;
  /** For tests; the app leaves it alone. */
  inBuild?: boolean;
}

export function hostOffer(input: OfferInput): HostFolders | null {
  const { platform, arch, packaged, env, resourcesPath, appDir, exists, inBuild = HOSTING_IN_BUILD } = input;
  if (platform !== 'win32' || arch !== 'x64') return null;
  let folders: HostFolders;
  if (packaged) {
    // Nothing in the environment of an installed app changes anything here.
    if (!inBuild || !env.LOCALAPPDATA) return null;
    folders = {
      hostDir: path.join(resourcesPath, 'host'),
      nodePath: path.join(resourcesPath, 'assistant', 'node.exe'),
      localAppData: env.LOCALAPPDATA,
      pgBinDir: null,
    };
  } else {
    // A development run names its own data folder, so that it never touches the installed app's host.
    if (env.RECOLUMN_HOSTING !== '1' || !env.RECOLUMN_HOST_DIR || !env.RECOLUMN_HOST_DATA) return null;
    const serverPort = Number(env.RECOLUMN_HOST_PORT);
    folders = {
      hostDir: env.RECOLUMN_HOST_DIR,
      nodePath: env.RECOLUMN_HOST_NODE || path.join(appDir, 'assistant', 'node.exe'),
      localAppData: env.RECOLUMN_HOST_DATA,
      pgBinDir: env.RECOLUMN_HOST_PG_BIN || null,
      ...(env.RECOLUMN_HOST_LISTEN === '1' ? { listen: true as const } : {}),
      ...(env.RECOLUMN_HOST_ADDRESS && isPinnableHost(env.RECOLUMN_HOST_ADDRESS) ? { testAddress: env.RECOLUMN_HOST_ADDRESS } : {}),
      ...(Number.isInteger(serverPort) && serverPort >= 1024 && serverPort <= 65_000 ? { serverPort } : {}),
    };
  }
  const present = exists(path.join(folders.hostDir, 'dist', 'hosted.mjs')) && exists(folders.nodePath);
  return present ? folders : null;
}
