// A stand-in for the desktop app's hosting bridge (window.__nbHost, which development and VITE_E2E
// builds take when the app offers none), so that the screens run without a server or a database.
// The test moves the state along with `emit`, as the main process would.
import type { App } from './app.ts';

export interface FakeHost {
  /** What the page asked for, in order. */
  calls: unknown[][];
  emit(state: Record<string, unknown>): void;
  /** Answers the setUp that is waiting. */
  finishSetUp(state: Record<string, unknown>): void;
  /** What `backupStatus` answers, changed by the calls as the main process would. */
  backups: Record<string, unknown>;
  /** An answer to give instead of the usual one, by method name. */
  answers: Record<string, unknown>;
  /** Tells the page that the status has changed, as a backup or a restore does. */
  activity(backup: unknown, restore?: unknown): void;
  /** Ends the restore that is waiting. */
  finishRestore(result: unknown): void;
}

export interface FakeOptions {
  state?: Record<string, unknown>;
  check?: Record<string, unknown>;
  backups?: Record<string, unknown>;
  answers?: Record<string, unknown>;
}

function install({ state: first, check, backups, answers }: Required<FakeOptions>) {
  let state: Record<string, unknown> = first;
  const listeners = new Set<(s: unknown) => void>();
  let finish: ((s: unknown) => void) | undefined;
  const calls: unknown[][] = [];
  const emit = (next: Record<string, unknown>) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  const answer = (name: string, next: Record<string, unknown>) => async () => {
    calls.push([name]);
    emit(next);
    return next;
  };
  let settings: Record<string, unknown> = first.settings as never ?? { keepAwake: true, startAtSignIn: false };
  let asked: unknown = first.asked ?? null;
  const activities = new Set<(a: unknown) => void>();
  const activity = (backup: unknown, restore: unknown = null) => {
    fake.backups.running = !!backup;
    fake.backups.progress = backup;
    fake.backups.restoreStep = restore;
    for (const listener of activities) listener({ backup, restore });
  };
  let restored: ((result: unknown) => void) | undefined;
  let aside = (answers.aside ?? []) as { id: string }[];
  let outcome: unknown = null;
  const finishRestore = (result: unknown) => {
    outcome = { at: new Date().toISOString(), kind: 'result', result };
    restored?.(result);
    activity(null);
  };
  const fake = { calls, emit, backups, answers, activity, finishRestore, finishSetUp: (next: Record<string, unknown>) => (emit(next), finish?.(next)) };
  /** A call of the backup screens: recorded, then what the test says, or what `usual` does. */
  const call =
    (name: string, usual: (...args: never[]) => unknown = () => ({ ok: true })) =>
    async (...args: never[]) => {
      calls.push([name, ...args]);
      return name in fake.answers ? fake.answers[name] : usual(...args);
    };
  const without = (warning: string) => (fake.backups.warnings = (fake.backups.warnings as string[]).filter((w) => w !== warning));
  const KEY = '7QF2M-9KD4T-XW83R-5HNJC-B6VZA';
  // `network` in the state is laid over this; `allowResult` there is what Windows answers.
  const network = () => ({
    listening: state.reachable === true,
    chosen: false,
    deviceSeen: false,
    rule: 'none',
    blocked: false,
    publicNetwork: false,
    policy: false,
    ...(state.network as Record<string, unknown> | undefined),
  });
  Object.assign(window, {
    __hostFake: fake,
    __nbHost: {
      state: async () => state,
      onChange(listener: (s: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      check: async () => check,
      setUp(input: unknown) {
        calls.push(['setUp', input]);
        return new Promise((resolve) => (finish = resolve));
      },
      start: async (input?: unknown) => {
        calls.push(input ? ['start', input] : ['start']);
        const next = (answers.start as Record<string, unknown> | undefined) ?? { phase: 'running', people: 0, connections: 0 };
        emit(next);
        // A start that is not answered, as one that hangs.
        if (answers.holdStart) await new Promise(() => {});
        return next;
      },
      accountState: async () => fake.answers.accountState ?? { signedIn: true },
      signIn: async (input: unknown) => {
        calls.push(['signIn', input]);
        const next = { ...state, ...((fake.answers.signIn as object) ?? { ownHost: 'connected' }) };
        emit(next);
        return next;
      },
      signInCode: async (code: string) => {
        calls.push(['signInCode', code]);
        const next = { ...state, ...((fake.answers.signInCode as object) ?? { ownHost: 'connected' }) };
        emit(next);
        return next;
      },
      accounts: call('accounts', () => ({
        ok: true,
        count: 3,
        accounts: [
          { name: 'Sam Example', email: 'sam@example.test', admin: true, disabled: false, locked: false, twoFactor: false, provider: false },
          { name: 'Kim Example', email: 'kim@example.test', admin: false, disabled: false, locked: true, twoFactor: true, provider: false },
          { name: 'Lee Example', email: 'lee@example.test', admin: false, disabled: true, locked: false, twoFactor: false, provider: false },
        ],
      })),
      resetPassword: call('resetPassword', (input: { signIn?: boolean }) => {
        if (input.signIn) emit({ ...state, ownHost: 'connected' });
        return { ok: true };
      }),
      stop: answer('stop', first.phase === 'not-set-up' ? { phase: 'not-set-up' } : { phase: 'stopped' }),
      retry: answer('retry', first.phase === 'not-set-up' && !answers.takeUp ? { phase: 'not-set-up' } : { phase: 'running', people: 0, connections: 0 }),
      network: async () => network(),
      allowNetwork: async () => {
        calls.push(['allowNetwork']);
        const result = state.allowResult ?? 'allowed';
        if (result === 'allowed') emit({ ...state, reachable: true, others: 'waiting', network: { ...(state.network as object), chosen: true, rule: 'ok' } });
        return { result, network: network() };
      },
      // `onlyResult` in the state is the refusal to answer with, leaving things as they were.
      onlyThisComputer: async () => {
        calls.push(['onlyThisComputer']);
        const result = state.onlyResult ?? 'done';
        if (result === 'done') emit({ ...state, reachable: false, others: 'local', elsewhere: undefined, network: { ...(state.network as object), chosen: false } });
        return { result, network: network() };
      },
      copyItDetails: async () => {
        calls.push(['copyItDetails']);
        return true;
      },
      openLogs: async () => void calls.push(['openLogs']),
      connect: answer('connect', { phase: 'running', people: 0, connections: 0, ownHost: 'connected' }),
      // `refuseChoice` in the state is the refusal to answer with. As the real one: `not_applied` saves
      // the choice and says what the server still does, any other refusal changes nothing.
      setProjectCreation: async (value: unknown) => {
        calls.push(['setProjectCreation', value]);
        const next = { ...state };
        if (state.refuseChoice !== 'not_saved') {
          const active = state.activeProjectCreation ?? state.projectCreation;
          next.projectCreation = value;
          if (state.refuseChoice && active !== value) next.activeProjectCreation = active;
          else delete next.activeProjectCreation;
        }
        emit(next);
        return state.refuseChoice ? { ...next, refused: state.refuseChoice } : next;
      },
      // `removalInfo` and `removeResult` in the state: what is shown first, and what removing answers.
      removalInfo: async () => ({ name: 'Studio PC', server: null, lastBackup: null, left: [], key: 'confirmed', asideKey: false, folderAway: false, ...(state.removalInfo as object) }),
      removeHosting: async (input: unknown) => {
        calls.push(['removeHosting', input]);
        const next = (state.removeResult as Record<string, unknown> | undefined) ?? { phase: 'not-set-up' };
        // Held until the test lets it answer.
        if (state.holdRemove) await new Promise<void>((resolve) => ((window as unknown as { __releaseRemove: () => void }).__releaseRemove = resolve));
        if (!next.refused) {
          if ((input as { data: string }).data === 'keep') check.kept = { name: 'Studio PC', date: '2026-03-04T05:06:07.000Z' };
          emit(next);
        }
        return next;
      },
      takeUp: async (input?: unknown) => {
        calls.push(input ? ['takeUp', input] : ['takeUp']);
        delete check.kept;
        const next = (answers.takeUp as Record<string, unknown> | undefined) ?? { phase: 'running', people: 0, connections: 0 };
        emit(next);
        return next;
      },
      settings: async () => settings,
      setKeepAwake: async (on: boolean) => {
        calls.push(['setKeepAwake', on]);
        if (state.refuseChoice) return { ...settings, refused: state.refuseChoice };
        return (settings = { ...settings, keepAwake: on });
      },
      setStartAtSignIn: async (on: boolean) => {
        calls.push(['setStartAtSignIn', on]);
        if (state.refuseChoice) return { ...settings, refused: state.refuseChoice };
        return (settings = { ...settings, startAtSignIn: on });
      },
      takeRequest: async () => {
        const was = asked;
        asked = null;
        return was;
      },
      onRequest: () => () => {},
      backupStatus: async () => ({ ...fake.backups }),
      onBackupChange(listener: (a: unknown) => void) {
        activities.add(listener);
        return () => activities.delete(listener);
      },
      chooseBackupFolder: call('chooseBackupFolder', () => ({ name: 'Backups', drive: 'E:', network: false })),
      useBackupFolder: call('useBackupFolder', () => {
        Object.assign(fake.backups, { folder: { name: 'Backups', drive: 'E:', network: false }, recoveryKey: 'unconfirmed', warnings: ['recovery_key_unconfirmed'] });
        return { ok: true };
      }),
      recoveryKey: call('recoveryKey', () => ({ ok: true, key: KEY })),
      confirmRecoveryKey: call('confirmRecoveryKey', (group: string) => {
        if (group.trim().toUpperCase() !== KEY.split('-').at(-1)) return { ok: false, code: 'wrong_group' };
        fake.backups.recoveryKey = 'confirmed';
        without('recovery_key_unconfirmed');
        return { ok: true };
      }),
      saveRecoveryKey: call('saveRecoveryKey', () => ({ ok: true, saved: true })),
      decideBackups: call('decideBackups', () => {
        Object.assign(fake.backups, { unknownBackups: [], goneBackups: [] });
        without('clean_up_stopped');
        return { ok: true };
      }),
      removeBackup: call('removeBackup'),
      backUpNow: call('backUpNow', () => {
        Object.assign(fake.backups, { lastSuccess: new Date().toISOString(), lastError: null });
        without('stale');
        activity(null);
        return { ok: true };
      }),
      checkBackups: call('checkBackups', () => ({ ok: true, backups: [{ name: '20260105T093000Z-0011223344556677', problem: null }], damaged: 0, missing: 0 })),
      cancelBackupCheck: call('cancelBackupCheck', () => undefined),
      chooseRestoreFolder: call('chooseRestoreFolder', () => ({ name: 'Backups', drive: 'E:', network: false })),
      restorableBackups: call('restorableBackups', () => ({
        ok: true,
        stores: [{ id: 'one', backups: [{ name: '20260105T093000Z-0011223344556677', createdAt: '2026-01-05T09:30:00.000Z', kind: 'scheduled', status: 'ok' }] }],
      })),
      // Runs until the test ends it with `finishRestore`, or it is cancelled.
      restore: (input: unknown) => {
        calls.push(['restore', input]);
        // The app tells of its first step a moment after it is asked; a test can have it say nothing yet.
        if (!answers.quietRestore) activity(null, 'reading');
        return new Promise((resolve) => (restored = resolve));
      },
      cancelRestore: call('cancelRestore', () => fake.finishRestore({ ok: false, code: 'cancelled' })),
      finishRestore: call('finishRestore', () => {
        fake.backups.restoreUnfinished = false;
        return { ok: true };
      }),
      restoreChoices: call('restoreChoices', () => ({ ok: true, workspaces: [] })),
      chooseRestore: call('chooseRestore', () => {
        fake.backups.restoreUnfinished = false;
        return { ok: true };
      }),
      // Not recorded: the backup screen asks as it opens.
      setAsideWorkspaces: async () => ({ ok: true, workspaces: aside }),
      putBackWorkspace: call('putBackWorkspace'),
      deleteSetAsideWorkspace: call('deleteSetAsideWorkspace', (id: string) => {
        aside = aside.filter((w) => w.id !== id);
        return { ok: true };
      }),
      // Not recorded: the app asks as it opens.
      restoreOutcome: async () => fake.answers.restoreOutcome ?? outcome,
      clearRestoreOutcome: async () => {
        calls.push(['clearRestoreOutcome']);
        outcome = null;
        delete fake.answers.restoreOutcome;
      },
      acceptLeftOut: call('acceptLeftOut', () => {
        for (const file of fake.backups.filesLeftOut as { accepted: boolean }[]) file.accepted = true;
        fake.backups.warnings = ['files_missing_accepted'];
        return { ok: true };
      }),
    },
  });
}

/** Nothing set up yet, as right after hosting is. */
const BACKUPS = {
  folder: null,
  time: '12:30',
  recoveryKey: 'none',
  running: false,
  progress: null,
  lastSuccess: null,
  lastError: null,
  filesLeftOut: [],
  unknownBackups: [],
  goneBackups: [],
  sameDrive: false,
  folderAway: false,
  restoreStep: null,
  problem: null,
  updateRefused: null,
  restoreUnfinished: false,
  warnings: ['no_folder'],
};

/** Set up and in order. */
export const BACKUPS_SET_UP = { ...BACKUPS, folder: { name: 'Backups', drive: 'E:', network: false }, recoveryKey: 'confirmed', warnings: [] };

const CHECK = { freeBytes: 50 * 1024 ** 3, requiredBytes: 5 * 1024 ** 3, downloadBytes: 27 * 1024 ** 2, blocked: null, computerName: 'STUDIO-PC' };

/** Reloads the app with the stand-in in place. */
export async function installFakeHost(app: App, { state = { phase: 'not-set-up' }, check = {}, backups = {}, answers = {} }: FakeOptions = {}): Promise<void> {
  await app.page.addInitScript(install, { state, check: { ...CHECK, ...check }, backups: { ...BACKUPS, ...backups }, answers });
  await app.page.reload();
  await app.page.waitForSelector('.menubar');
  await app.page.waitForFunction(() => !!window.__nb?.commands);
}

type Mark = 'todo' | 'current' | 'done' | 'attention' | 'failed';

/** The steps of a setup or a start as the main process would list them, one mark for each. */
export function hostRun(kind: 'setup' | 'start', ...marks: Mark[]) {
  const ids = kind === 'setup' ? ['program', 'database', 'account', 'server', 'signin'] : ['database', 'check', 'server', 'signin'];
  return { kind, steps: ids.map((id, i) => ({ id, mark: marks[i] ?? 'todo' })) };
}

export const hostCalls = (app: App) => app.page.evaluate(() => (window as unknown as { __hostFake: FakeHost }).__hostFake.calls);
export const emitHost = (app: App, state: Record<string, unknown>) => app.page.evaluate((s) => (window as unknown as { __hostFake: FakeHost }).__hostFake.emit(s), state);
export const finishSetUp = (app: App, state: Record<string, unknown>) => app.page.evaluate((s) => (window as unknown as { __hostFake: FakeHost }).__hostFake.finishSetUp(s), state);
