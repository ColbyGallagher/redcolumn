// What the page may ask of backups and restores (the `host:backup-`, `host:restore` and `host:set-aside`
// channels). No Electron imports, so it runs under node --test; ipc.ts puts it behind the channels, for
// the app's own windows only.
//
// Everything from the page is checked here. A folder is only ever one the person picked in a dialog of the
// main process: the page is given its label and never sends a path. What goes back holds codes, labels and
// what a person is shown: never a path, a key or an error's text. The recovery key goes back only from the
// call that asks for it.
import path from 'node:path';
import type { HostBlock } from './bridge';
import { folderLabel, type BackupActionCode, type BackupCheck, type FolderLabel, type HostBackups } from './backup-service';
import { isShownFiles } from './backup-state';
import type { RestoreResult } from './restore';

export type FolderPurpose = 'backup' | 'restore';

export type CallFailure = { ok: false; code: BackupActionCode | 'unexpected' | 'terms_not_accepted' | HostBlock | 'not_enough_space' };

/** A check of every backup, in names and counts. */
export type BackupCheckSummary =
  | { ok: true; backups: { name: string; problem: string | null }[]; damaged: number; missing: number }
  | Extract<BackupCheck, { ok: false }>;

export interface BackupCallsOptions<From> {
  backups: Pick<
    HostBackups,
    | 'status' | 'chooseFolder' | 'recoveryKey' | 'confirmRecoveryKey' | 'backUpNow' | 'verify' | 'cancelVerify' | 'list' | 'restorable' | 'restore'
    | 'cancelRestore' | 'setAside' | 'putBack' | 'deleteSetAside' | 'acceptLeftOut' | 'saveRecoveryKey' | 'decide' | 'remove'
    | 'finishRestore' | 'restoreChoices' | 'chooseRestore' | 'restoreOutcome' | 'clearRestoreOutcome'
  >;
  /** A save dialog for the recovery key's file over the window that asked; `null` where it was closed. */
  pickKeyFile: (from: From) => Promise<string | null>;
  /** What is written to that file, in the interface language. */
  keyFile: (key: string) => string;
  /** A folder dialog over the window that asked; `null` where it was closed. */
  pickFolder: (purpose: FolderPurpose, from: From) => Promise<string | null>;
  log?: (event: string) => void;
  /**
   * What a restore needs of this computer. One that does not host yet gets the database program for
   * it, under Microsoft’s terms, and its folder for hosted data has to be one a database can use.
   */
  restoreCheck: () => Promise<{ needsTerms: boolean; blocked: HostBlock | 'not_enough_space' | null }>;
}

/** A recovery key as typed, a folder or backup name: nothing the page sends is longer. */
const MAX_TEXT = 200;
const MAX_FILES = 100_000;
const MAX_NAMES = 1_000;

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT;
const isNames = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= MAX_NAMES && v.every(isText);
const isFlag = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';
const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const invalid = { ok: false, code: 'invalid_request' } as const;

/** One handler for each channel. None rejects with anything but the word `unexpected`. */
export function createBackupCalls<From>({ backups, pickFolder, pickKeyFile, keyFile, restoreCheck, log }: BackupCallsOptions<From>) {
  const picked: Partial<Record<FolderPurpose, string>> = {};
  const choose = async (purpose: FolderPurpose, from: From): Promise<FolderLabel | null> => {
    const folder = await pickFolder(purpose, from);
    if (folder === null) return null;
    picked[purpose] = folder;
    // folderLabel names the folder that holds the one it is given.
    return folderLabel(path.join(folder, 'store'));
  };
  const noFolder = { ok: false, code: 'choose_folder_again' } as const;

  const calls = {
    'host:backup-status': () => backups.status(),
    'host:backup-choose-folder': (_input: unknown, from: From) => choose('backup', from),
    'host:backup-use-folder': async (input: unknown) => {
      const choices = input === undefined ? {} : record(input);
      if (!choices) return invalid;
      const { recoveryKey, newRecoveryKey, loseKey, replaceDamagedState } = choices;
      if ((recoveryKey !== undefined && !isText(recoveryKey)) || !isFlag(newRecoveryKey) || !isFlag(loseKey) || !isFlag(replaceDamagedState)) return invalid;
      if (!picked.backup) return noFolder;
      return backups.chooseFolder(picked.backup, { recoveryKey, newRecoveryKey, loseKey, replaceDamagedState });
    },
    'host:backup-recovery-key': async () => ({ ok: true as const, key: await backups.recoveryKey() }),
    'host:backup-save-recovery-key': async (_input: unknown, from: From) => {
      const file = await pickKeyFile(from);
      return file === null ? { ok: true as const, saved: false } : backups.saveRecoveryKey(file, keyFile).then((done) => (done.ok ? { ok: true as const, saved: true } : done));
    },
    'host:backup-decide': async (input: unknown) => (isNames(input) ? backups.decide(input) : invalid),
    'host:backup-remove': async (input: unknown) => (isText(input) ? backups.remove(input) : invalid),
    'host:backup-confirm-recovery-key': async (input: unknown) => (isText(input) ? backups.confirmRecoveryKey(input) : invalid),
    'host:backup-now': () => backups.backUpNow(),
    'host:backup-check': async (): Promise<BackupCheckSummary> => {
      const check = await backups.verify();
      if (!check.ok) return check;
      const { result } = check;
      return { ok: true, backups: result.backups.map(({ name, problem }) => ({ name, problem })), damaged: result.damaged.length, missing: result.missing.length };
    },
    'host:backup-cancel-check': async () => backups.cancelVerify(),
    'host:backup-list': () => backups.list(),
    'host:backup-accept-left-out': async (input: unknown) => (isShownFiles(input) && input.length <= MAX_FILES ? backups.acceptLeftOut(input) : invalid),
    'host:restore-choose-folder': (_input: unknown, from: From) => choose('restore', from),
    'host:restore-list': async (input: unknown) => {
      if (!isText(input)) return invalid;
      return picked.restore ? backups.restorable(picked.restore, input) : noFolder;
    },
    'host:restore': async (input: unknown): Promise<RestoreResult | CallFailure> => {
      const { store, name, recoveryKey, confirmOldHostOff, termsAccepted } = record(input) ?? {};
      if (!isText(store) || !isText(name) || !isText(recoveryKey) || typeof confirmOldHostOff !== 'boolean') return invalid;
      if (!picked.restore) return noFolder;
      const { needsTerms, blocked } = await restoreCheck();
      if (needsTerms && termsAccepted !== true) return { ok: false, code: 'terms_not_accepted' };
      if (blocked) return { ok: false, code: blocked };
      return backups.restore({ folder: picked.restore, store, name, recoveryKey, confirmOldHostOff });
    },
    'host:restore-finish': async () => {
      await backups.finishRestore();
      return (await backups.status()).restoreUnfinished ? { ok: false as const, code: 'restore_unfinished' as const } : { ok: true as const };
    },
    'host:restore-choices': async () => ({ ok: true as const, workspaces: await backups.restoreChoices() }),
    'host:restore-choose': async (input: unknown) => (isText(input) ? backups.chooseRestore(input) : invalid),
    'host:restore-outcome': () => backups.restoreOutcome(),
    'host:restore-outcome-seen': () => backups.clearRestoreOutcome(),
    'host:restore-cancel': async () => backups.cancelRestore(),
    'host:set-aside': async () => ({ ok: true as const, workspaces: await backups.setAside() }),
    'host:set-aside-put-back': async (input: unknown) => (isText(input) ? backups.putBack(input) : invalid),
    'host:set-aside-delete': async (input: unknown) => {
      // A name alone never takes a recovery key with it.
      const { id, loseKey } = (typeof input === 'object' && input !== null ? input : { id: input }) as { id?: unknown; loseKey?: unknown };
      return isText(id) && isFlag(loseKey) ? (loseKey === true ? backups.deleteSetAside(id, true) : backups.deleteSetAside(id)) : invalid;
    },
  };

  // An error's own words can hold a path: none of them leaves.
  return Object.fromEntries(
    Object.entries(calls).map(([channel, call]) => [
      channel,
      async (input: unknown, from: From) => {
        try {
          return await (call as (input: unknown, from: From) => Promise<unknown>)(input, from);
        } catch {
          log?.('backup_call_failed');
          // These two have no place for a code in what they answer.
          if (channel === 'host:backup-status' || channel === 'host:restore-outcome' || channel.endsWith('choose-folder')) throw new Error('unexpected');
          return { ok: false, code: 'unexpected' };
        }
      },
    ]),
  ) as Record<keyof typeof calls, (input: unknown, from: From) => Promise<unknown>>;
}
