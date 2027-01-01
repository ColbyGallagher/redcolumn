// Starting with Windows (plan 6.3): what a start with `--hosting` does, and the login item. No
// Electron imports, so it runs under node --test.

/** What the login item starts the app with. */
export const HOSTING_ARG = '--hosting';

/** `background`: no window, and hosting is started. `nothing`: the app ends at once. */
export type StartPlan = 'window' | 'background' | 'nothing';

export function startPlan(argv: readonly string[], offered: boolean): StartPlan {
  if (!argv.includes(HOSTING_ARG)) return 'window';
  return offered ? 'background' : 'nothing';
}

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
