// Starting with Windows (plan 6.3): what a start with `--hosting` does, the login item, and the
// installer's request to stop hosting. No Electron imports, so it runs under node --test.

/** What the login item starts the app with. */
export const HOSTING_ARG = '--hosting';

/** `background`: no window, and hosting is started. `nothing`: the app ends at once. */
export type StartPlan = 'window' | 'background' | 'nothing';

export function startPlan(argv: readonly string[], offered: boolean): StartPlan {
  if (!argv.includes(HOSTING_ARG)) return 'window';
  return offered ? 'background' : 'nothing';
}

/** What the installer starts the app with (build/installer-hosting.nsh). */
export const STOP_ARG = '--stop-hosting';

/**
 * The installer's request: a command line that is the flag and nothing else. A redcolumn: link or a
 * file name is always an argument of its own, so neither can make one. Looked at by the copy that
 * was started, on its own command line: the one a running app is handed has been rearranged.
 */
export function isStopRequest(argv: readonly string[], packaged: boolean): boolean {
  if (packaged) return argv.length === 2 && argv[1] === STOP_ARG;
  // From source the app's folder comes first, and a test names its profile.
  const rest = argv.slice(1).filter((arg) => !arg.startsWith('--user-data-dir='));
  return rest.length === 2 && rest[0]?.startsWith('-') === false && rest[1] === STOP_ARG;
}

/** What a second copy of the app says of itself to the first. */
export interface SecondCopy {
  stopHosting: boolean;
}

export const asksToStop = (data: unknown): boolean => (data as Partial<SecondCopy> | null | undefined)?.stopHosting === true;

/** The part of Electron's `app` used here. */
export interface LoginApi {
  getLoginItemSettings: (options: { args: string[] }) => { openAtLogin: boolean; executableWillLaunchAtLogin?: boolean };
  setLoginItemSettings: (settings: { openAtLogin: boolean; args: string[]; enabled?: boolean }) => void;
}

/**
 * The login item, as Windows has it: a person can switch it off in Task Manager. `null` in a run
 * from source, whose program is Electron itself, so there is nothing to start at sign-in.
 */
export function createLoginItem(api: LoginApi, packaged: boolean) {
  const args = [HOSTING_ARG];
  const read = (): boolean | null => {
    if (!packaged) return null;
    const found = api.getLoginItemSettings({ args });
    return found.openAtLogin && found.executableWillLaunchAtLogin !== false;
  };
  return {
    read,
    write(on: boolean): boolean | null {
      if (!packaged) return null;
      api.setLoginItemSettings({ openAtLogin: on, args, ...(on ? { enabled: true } : {}) });
      return read();
    },
  };
}
export type LoginItem = ReturnType<typeof createLoginItem>;
