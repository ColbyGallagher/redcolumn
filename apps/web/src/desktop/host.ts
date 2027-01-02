/** The preload bridge. Present only inside the Electron app. */

export interface DesktopToken {
  /** Empty for a document moved from another window that has no file on disk. */
  token: string;
  name: string;
  /** A document moved from another window: collect its contents with `takeTransfer`. */
  transfer?: string;
  /** The moved document has changes not yet saved to its file. */
  dirty?: boolean;
}

export interface DesktopAuth {
  accessToken: string;
  expiresAt: number;
  email: string;
  name: string;
}

/** Who signed in to Microsoft; the token stays in the main process. */
export interface DesktopAccount {
  expiresAt: number;
  email: string;
  name: string;
}

/** A Microsoft Graph call made by the main process, which attaches the token (apps/desktop/src/graph.ts). */
export interface GraphRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  level: number;
}

export interface GraphReply {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Uint8Array;
  authNeeded?: boolean;
}

export interface DesktopFolderFile {
  id: string;
  name: string;
  mimeType: string;
  version: string;
  size: number;
  createdTime: string;
  properties: Record<string, string>;
}

export interface DesktopFolders {
  pick(purpose: 'create' | 'open' | 'session-create' | 'session-open'): Promise<{ id: string; name: string } | null>;
  list(id: string): Promise<DesktopFolderFile[]>;
  download(id: string): Promise<Uint8Array>;
  createFolder(parent: string, name: string): Promise<string>;
  createFile(folder: string, name: string, body: Uint8Array, props: Record<string, string>): Promise<DesktopFolderFile>;
  updateContent(id: string, body: Uint8Array): Promise<string>;
  updateProperties(id: string, props: Record<string, string>): Promise<string>;
  remove(id: string): Promise<void>;
  ownedByMe(id: string): Promise<boolean>;
  show(id: string): Promise<void>;
  /** Moves a Live Session folder this install made to the recycle bin (the host ended it). */
  removeSession(id: string): Promise<void>;
}

export type PrintMode = 'viewer' | 'verb' | 'images';
export interface UpdateNoteSection {
  title?: string;
  items: string[];
}

/**
 * Where the desktop app stands on updates (apps/desktop/src/update-service.ts). It checks the
 * newest GitHub release at every launch. `available` is a newer version the app cannot install by
 * itself (open `url`); `downloading` and `ready` are the in-app update, installed only when the
 * person calls `installUpdate` (Restart to update).
 */
export interface UpdateState {
  status: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'unavailable';
  current: string;
  latest?: string;
  url?: string;
  percent?: number;
  notes?: UpdateNoteSection[];
}

export interface PrinterList {
  printers: { name: string; displayName: string }[];
  defaultName: string | null;
  /** Whether a printer's own settings window can be opened. */
  properties: boolean;
}

/** Matches JobSettings in apps/desktop/src/printOptions.ts, which checks it. */
export interface PrintJobSettings {
  deviceName: string;
  copies: number;
  width: number;
  height: number;
  greyscale: boolean;
  /** Two-sided printing; left out, the printer's own setting. */
  duplex?: 'one-sided' | 'long-edge' | 'short-edge';
}

/** Hosting a server on this computer (apps/desktop/src/host/bridge.ts). Codes and numbers only. */
export type DesktopHostPhase = 'not-set-up' | 'downloading' | 'setting-up' | 'stopped' | 'starting' | 'updating' | 'running' | 'backing-up' | 'stopping' | 'failed';

/** How signing this app in to its own server went. */
export type DesktopHostSignIn =
  | 'connected'
  | 'needs_sign_in'
  | 'failed'
  | 'address_in_use'
  | 'not_allowed'
  | 'wrong_password'
  | 'locked'
  | 'disabled'
  | 'provider'
  | 'code_needed'
  | 'wrong_code'
  | 'too_many'
  | 'email_used';

export type DesktopHostStepId = 'program' | 'database' | 'check' | 'update' | 'server' | 'account' | 'signin';
/** The steps of a setup or a start, and how far they have got. `attention`: the person has something to do. */
export interface DesktopHostRun {
  kind: 'setup' | 'start';
  steps: { id: DesktopHostStepId; mark: 'todo' | 'current' | 'done' | 'attention' | 'failed' }[];
}

/** An account typed in the hosting window. With a `name` it is made first, as an admin of the server. */
export interface DesktopHostAccountInput {
  email: string;
  password: string;
  name?: string;
}

export interface DesktopHostAccount {
  name: string;
  email: string;
  admin: boolean;
  disabled: boolean;
  locked: boolean;
  twoFactor: boolean;
  /** Signs in through a provider only. */
  provider: boolean;
}

export type DesktopHostAccountsRefusal = 'invalid_input' | 'not_running' | 'busy' | 'no_account' | 'account_disabled' | 'account_provider' | 'failed';
export type DesktopHostAccounts = { ok: true; accounts: DesktopHostAccount[]; count: number } | { ok: false; code: DesktopHostAccountsRefusal };
export type DesktopHostReset = { ok: true } | { ok: false; code: DesktopHostAccountsRefusal };

export interface DesktopHostState {
  run?: DesktopHostRun;
  phase: DesktopHostPhase;
  /** While downloading. */
  progress?: { phase: 'download' | 'verify' | 'unpack' | 'check' | 'install'; received?: number; total?: number };
  /** `recovering`: after an unexpected stop. `waiting`: before trying again after a crash. */
  step?: 'installing' | 'database' | 'account' | 'server' | 'recovering' | 'waiting';
  people?: number;
  connections?: number;
  /** `code` is one of the codes in hosting/failures.ts. */
  failure?: { code: string; canRetry: boolean };
  /** After a start that stopped because the data was not backed up before its update: why not. */
  updateRefused?: string;
  /** Why the request this answers was not carried out. */
  refused?: DesktopHostRefusal;
  /** How signing this app in to its own server went. Absent where that was never tried. */
  ownHost?: 'connecting' | DesktopHostSignIn;
  /** `host:<hostId>` of this computer's own server, once signing in to it has been tried. */
  /** While running: whether other computers are told where it is. */
  reachable?: boolean;
  /** While running: another device is connected. */
  elsewhere?: true;
  /**
   * While running: how things stand with others. Only this computer is served, Windows may be keeping
   * them out, no other device has connected yet, or one has.
   */
  others?: 'local' | 'shut' | 'unsure' | 'waiting' | 'nobody';
  server?: string;
  /** Once set up: who may create projects on this server. */
  projectCreation?: 'everyone' | 'admins';
  /** While hosted data is being restored, or a workspace set aside is put back or deleted. */
  busy?: 'restore' | 'workspace' | 'remove';
  /** Only while the running server still does something else than the saved choice. */
  activeProjectCreation?: 'everyone' | 'admins';
}

export type DesktopHostRefusal =
  | 'busy'
  | 'already_set_up'
  | 'not_set_up'
  | 'not_running'
  | 'invalid_input'
  | 'shut_down'
  | 'not_saved'
  | 'not_applied'
  | 'synced_folder'
  | 'network_drive'
  | 'linked_folder'
  | 'unsupported_path'
  | 'check_failed'
  | 'not_enough_space'
  | 'wrong_name'
  | 'not_removed'
  | 'not_taken_up'
  | 'take_up_blocked'
  | 'recovery_key_unconfirmed'
  | 'startup_refused'
  | 'unexpected';

export interface DesktopHostSettings {
  /** Keep this computer from sleeping while it hosts. */
  keepAwake: boolean;
  /** Whether Windows starts hosting at sign-in; `null` in a run that cannot (from source). */
  startAtSignIn: boolean | null;
  /** Why the change this answers was not made. */
  refused?: DesktopHostRefusal;
}

export interface DesktopHostCheck {
  /** Data kept here when hosting was removed, which can be taken up again. */
  kept?: { name: string | null; date: string | null };
  freeBytes: number | null;
  requiredBytes: number;
  downloadBytes: number;
  blocked: 'synced_folder' | 'network_drive' | 'linked_folder' | 'unsupported_path' | 'check_failed' | null;
  computerName: string;
}

export interface DesktopHostSetUpInput {
  displayName: string;
  name: string;
  email: string;
  password: string;
  /** The person agreed to Microsoft's terms for the files that come with the database. */
  termsAccepted: boolean;
}

/** Backups and restores (apps/desktop/src/host/backup-calls.ts). Codes, labels and what a person is shown. */
export type DesktopBackupCode =
  | 'busy' | 'cancelled' | 'unexpected' | 'invalid_request' | 'not_running' | 'not_set_up' | 'host_running'
  | 'choose_folder_again' | 'recovery_key_needed' | 'recovery_key_typo' | 'wrong_recovery_key' | 'no_recovery_key' | 'wrong_group'
  // And the codes of the backup runner and of hosting, to be shown by a text of their own.
  | (string & {});

export type DesktopBackupFailure = { ok: false; code: DesktopBackupCode };
export type DesktopBackupAction = { ok: true } | DesktopBackupFailure;

export interface DesktopFolderLabel {
  /** The last part of the folder; empty for a whole drive. */
  name: string;
  drive: string | null;
  network: boolean;
}

export interface DesktopFileUse {
  project: string;
  document?: string;
}

export interface DesktopShownFile {
  sha256: string;
  reason: 'missing' | 'unreadable';
  uses: DesktopFileUse[];
}

export interface DesktopBackupProgress {
  step: 'preparing' | 'dumping' | 'encrypting' | 'cleaning' | 'checking';
  done?: number;
  total?: number;
}

export type DesktopRestoreStep = 'preparing' | 'reading' | 'database' | 'switching';

export interface DesktopBackupActivity {
  backup: DesktopBackupProgress | null;
  restore: DesktopRestoreStep | null;
}

export interface DesktopBackupStatus {
  folder: DesktopFolderLabel | null;
  /** When the daily backup is made, HH:MM. */
  time: string;
  recoveryKey: 'none' | 'unconfirmed' | 'confirmed';
  running: boolean;
  progress: DesktopBackupProgress | null;
  lastSuccess: string | null;
  lastError: DesktopBackupCode | null;
  filesLeftOut: (DesktopShownFile & { accepted: boolean })[];
  /** Backups in the folder that this computer did not make, and ones it made that are gone. */
  unknownBackups: string[];
  goneBackups: string[];
  /** The backup folder is on the drive the hosted data is on. */
  sameDrive: boolean;
  /** The backup folder cannot be reached now. */
  folderAway: boolean;
  restoreStep: DesktopRestoreStep | null;
  problem: DesktopBackupCode | null;
  updateRefused: DesktopBackupCode | null;
  restoreUnfinished: boolean;
  warnings: string[];
}

export interface DesktopBackupInfo {
  name: string;
  createdAt: string | null;
  kind: 'scheduled' | 'manual' | 'before-update' | null;
  /** 'ok', or why it cannot be restored. */
  status: string;
  missingFiles?: number;
  unreadableFiles?: number;
}

export interface DesktopWorkspace {
  id: string;
  label: string | null;
  date: string | null;
  bytes: number;
  whole: boolean;
  /** It holds the only copy of the recovery key for its backups. */
  unconfirmedKey?: true;
}

export type DesktopRestoreOutcome = { at: string } & (
  | { kind: 'result'; result: DesktopRestoreResult }
  /** The app ended during the switch, and the next start finished it. */
  | { kind: 'resumed' }
  /** The app ended before the switch: nothing was changed. */
  | { kind: 'interrupted' }
);

export type DesktopRestoreResult =
  | {
      ok: true;
      madeAt: string;
      kept: string | null;
      backups: DesktopBackupAction;
      admins: { name: string; email: string }[];
      adminCount?: number;
      missing?: DesktopFileUse[];
      missingCount?: number;
      unreadable?: DesktopFileUse[];
      unreadableCount?: number;
      notices: string[];
    }
  /** `needed`: with `disk_full`, the bytes it needs free. */
  | (DesktopBackupFailure & { needed?: number });
/** Whether others on the network can use this computer's server (apps/desktop/src/host/network.ts). */
export interface DesktopHostNetwork {
  /** The server is running and others on the network are told where it is. */
  listening: boolean;
  /** The person chose to let others in. */
  chosen: boolean;
  /** Another device has signed in at some time. */
  deviceSeen: boolean;
  /** The Windows Firewall rule; `unknown` when Windows would not say. */
  rule: 'ok' | 'none' | 'stale' | 'unknown';
  /** Windows Firewall has a rule that blocks this program. */
  blocked: boolean;
  publicNetwork: boolean;
  /** The organisation's settings do not let a rule work. */
  policy: boolean;
}

export type DesktopHostAllow = 'allowed' | 'busy' | 'public_network' | 'policy' | 'refused' | 'needs_admin' | 'elevation_blocked' | 'timeout' | 'failed';

/** `not_applied`: saved, but hosting could not be started again. */
export type DesktopHostOnly = 'done' | 'busy' | 'not_saved' | 'not_applied';

export interface DesktopHostRemovalInfo {
  name: string | null;
  /** `host:<hostId>`: this app's own entry for the server. */
  server: string | null;
  lastBackup: string | null;
  /** What a removal that was begun could not delete yet. */
  left: ('data' | 'set_aside' | 'program')[];
  /** Of the recovery key for the backups of what is hosted. `unconfirmed`: its only copy is here. */
  key: 'none' | 'unconfirmed' | 'confirmed';
  /** A workspace set aside holds the only copy of the key for its backups. */
  asideKey: boolean;
  folderAway: boolean;
}

export interface DesktopHostBridge {
  state(): Promise<DesktopHostState>;
  network(): Promise<DesktopHostNetwork>;
  /** Asks Windows for the firewall rule, then opens hosting to the network. */
  allowNetwork(): Promise<{ result: DesktopHostAllow; network: DesktopHostNetwork }>;
  /** Stops letting others in: saved, and hosting starts again. */
  onlyThisComputer(): Promise<{ result: DesktopHostOnly; network: DesktopHostNetwork }>;
  /** Puts what someone who looks after computers needs to know on the clipboard. */
  copyItDetails(): Promise<boolean>;
  onChange(listener: (state: DesktopHostState) => void): () => void;
  check(): Promise<DesktopHostCheck>;
  /** First setup and the first start. A failure is in the state it resolves to. */
  setUp(input: DesktopHostSetUpInput): Promise<DesktopHostState>;
  start(account?: DesktopHostAccountInput): Promise<DesktopHostState>;
  /** This computer's own server, and whether this app is signed in to it. */
  accountState(): Promise<{ signedIn: boolean; server?: string }>;
  /** While running: signs in, making the account first where it has a name. */
  signIn(account: DesktopHostAccountInput): Promise<DesktopHostState>;
  signInCode(code: string): Promise<DesktopHostState>;
  accounts(): Promise<DesktopHostAccounts>;
  /** Signs that account out everywhere. `signIn`: this app signs in with the new password. */
  resetPassword(input: { email: string; password: string; signIn?: boolean }): Promise<DesktopHostReset>;
  /** Also cancels a setup that is under way. */
  stop(): Promise<DesktopHostState>;
  retry(): Promise<DesktopHostState>;
  openLogs(): Promise<void>;
  /** Signing this app in to its own server, asked for again. */
  connect(): Promise<DesktopHostState>;
  /** Saved, and taken by a running server at once. */
  setProjectCreation(value: 'everyone' | 'admins'): Promise<DesktopHostState>;
  settings(): Promise<DesktopHostSettings>;
  setKeepAwake(on: boolean): Promise<DesktopHostSettings>;
  setStartAtSignIn(on: boolean): Promise<DesktopHostSettings>;
  /** What the notification area asked for, once. */
  takeRequest(): Promise<'invite' | null>;
  /** What the question before removing hosting shows. */
  removalInfo(): Promise<DesktopHostRemovalInfo>;
  /** Takes hosting off this computer. Deleting everything needs the computer's name as typed. */
  removeHosting(input: { data: 'keep' } | { data: 'delete'; name: string; loseKey?: true }): Promise<DesktopHostState>;
  /** Hosts the data kept here when hosting was removed. */
  takeUp(account?: DesktopHostAccountInput): Promise<DesktopHostState>;
  onRequest(listener: () => void): () => void;
  /** Never rejects for what is wrong with the backups: that is in the answer. */
  backupStatus(): Promise<DesktopBackupStatus>;
  onBackupChange(listener: (activity: DesktopBackupActivity) => void): () => void;
  /** A folder dialog; `null` where it was closed. */
  chooseBackupFolder(): Promise<DesktopFolderLabel | null>;
  /** Backs up to the folder last chosen: with the typed recovery key, or a new one, where asked for. */
  useBackupFolder(choices?: { recoveryKey?: string; newRecoveryKey?: boolean; loseKey?: boolean; replaceDamagedState?: boolean }): Promise<DesktopBackupAction>;
  /** To show, until it has been confirmed: then `null`. */
  recoveryKey(): Promise<{ ok: true; key: string | null } | DesktopBackupFailure>;
  confirmRecoveryKey(lastGroup: string): Promise<DesktopBackupAction>;
  /** Writes the key being shown to a file chosen in a save dialog; `saved: false` where it was closed. */
  saveRecoveryKey(): Promise<{ ok: true; saved: boolean } | DesktopBackupFailure>;
  /** Keeps the folder as it is, with these unknown or gone backups. */
  decideBackups(names: string[]): Promise<DesktopBackupAction>;
  removeBackup(name: string): Promise<DesktopBackupAction>;
  backUpNow(): Promise<DesktopBackupAction>;
  /** Reads every backup in full. */
  checkBackups(): Promise<{ ok: true; backups: { name: string; problem: string | null }[]; damaged: number; missing: number } | DesktopBackupFailure>;
  cancelBackupCheck(): Promise<void>;
  listBackups(): Promise<{ ok: true; backups: DesktopBackupInfo[] } | DesktopBackupFailure>;
  /** Goes on without these files, as `backupStatus` listed them. */
  acceptLeftOut(files: DesktopShownFile[]): Promise<DesktopBackupAction>;
  chooseRestoreFolder(): Promise<DesktopFolderLabel | null>;
  restorableBackups(recoveryKey: string): Promise<{ ok: true; stores: { id: string; backups: DesktopBackupInfo[] }[] } | DesktopBackupFailure>;
  /** From the folder chosen for it. Hosting is stopped and stays stopped. */
  restore(input: { store: string; name: string; recoveryKey: string; confirmOldHostOff: boolean; termsAccepted?: boolean }): Promise<DesktopRestoreResult>;
  /** Has no effect once the restored copy is being put in place. */
  cancelRestore(): Promise<void>;
  /** Finishes a restore that was left half way. `restore_unfinished`: it still is. */
  finishRestore(): Promise<DesktopBackupAction>;
  /** What to choose between when the record of a restore cannot be read; otherwise empty. */
  restoreChoices(): Promise<{ ok: true; workspaces: (DesktopWorkspace & { kind: 'current' | 'restored' | 'previous' })[] } | DesktopBackupFailure>;
  chooseRestore(id: string): Promise<DesktopBackupAction>;
  /** How a restore went that no window has been told of yet. */
  restoreOutcome(): Promise<DesktopRestoreOutcome | null>;
  clearRestoreOutcome(): Promise<void>;
  setAsideWorkspaces(): Promise<{ ok: true; workspaces: DesktopWorkspace[] } | DesktopBackupFailure>;
  putBackWorkspace(id: string): Promise<DesktopBackupAction>;
  deleteSetAsideWorkspace(id: string, loseKey?: true): Promise<DesktopBackupAction>;
}

export interface RedcolumnDesktop {
  isDesktop: true;
  /** OS platform reported by Electron (`win32`, `darwin`, `linux`, …). */
  platform?: string;
  /** Open and Save As use native dialogs so the main process can remember the path. */
  nativeFiles: boolean;
  printMode: PrintMode;
  /** The organisation's policy, read by the main process at startup (read it through desktop/policy.ts). Absent in desktop apps from before managed policy. */
  policy?: unknown;
  tokenForFile(file: File): Promise<string | null>;
  /** Dragging pages out to the file manager (apps/desktop/src/dragOut.ts). Absent in older desktop apps. */
  dragOut?: {
    prepare(name: string, data: Uint8Array): Promise<string | null>;
    start(id: string): void;
    /** Windows virtual-file async drag: starts immediately without waiting for bytes; null when unavailable. */
    startVirtual?(name: string): Promise<string | null>;
    /** Supplies the extracted PDF bytes to a pending virtual drag. */
    finishVirtual?(id: string, data: Uint8Array): Promise<boolean>;
    /** Marks a pending virtual drag as failed so the drop target aborts cleanly. */
    failVirtual?(id: string): Promise<boolean>;
    /** Cancels an active or pending virtual drag. */
    cancelVirtual?(id: string): Promise<boolean>;
    /** Lifecycle events from the native virtual drag session. */
    onVirtualEvent?(
      cb: (event: {
        id: string;
        type: 'drag-ended' | 'end-operation' | 'finished';
        result?: 'dropped' | 'cancelled' | 'error';
        asyncStarted?: boolean;
        droppedOnSelf?: boolean;
        ok?: boolean;
      }) => void,
    ): () => void;
    /** Whether a dropped file is one dragged out of this app. */
    isOwn(file: File): boolean;
  };
  /** `kind` narrows the dialog to pictures or opens it to any file; the default is PDFs and pictures. */
  pickOpen(kind?: 'document' | 'image' | 'any'): Promise<DesktopToken[] | null>;
  pickSave(suggestedName: string): Promise<DesktopToken | null>;
  readToken(token: string): Promise<Uint8Array>;
  writeToken(token: string, data: Uint8Array): Promise<boolean>;
  showInFolder(token: string): Promise<boolean>;
  /** Reveals a token-scoped file in Explorer / Finder / the file manager. */
  revealFile?(token: string): Promise<boolean>;
  /** Puts a token-scoped file's full path on the clipboard; false when the file is gone. Absent in desktop apps from before it. */
  copyFilePath?(token: string): Promise<boolean>;
  /** False when the file has been moved, renamed or deleted since. Absent in desktop apps from before the check. */
  tokenExists?(token: string): Promise<boolean>;
  /** Drops a remembered path, for a document removed from this device. */
  forgetToken(token: string): Promise<boolean>;
  takeLaunchFiles(): Promise<DesktopToken[]>;
  onLaunchFiles(cb: (files: DesktopToken[]) => void): () => void;
  /** Links to a comment the app was started with or handed while running (redcolumn://markup?…). Absent in desktop apps from before such links. */
  takeMarkupLinks?(): Promise<{ doc: string; markup: string; name: string }[]>;
  onMarkupLinks?(cb: (links: { doc: string; markup: string; name: string }[]) => void): () => void;
  /** Stapler / Combine: pick files or folders, pick an output directory, write output PDFs, and receive Explorer right-click batches. */
  stapler?: DesktopStapler;
  /** With settings, prints the vector PDF directly to the named printer; without, uses the system print verb. */
  printPdf(bytes: Uint8Array, settings?: PrintJobSettings): Promise<void>;
  /**
   * Opens a new email draft with the PDF attached, in the program that handles .eml files; rejects
   * when it cannot. Windows only (absent elsewhere and where policy turns sharing off).
   */
  emailDraft?(bytes: Uint8Array, fileName: string, subject: string): Promise<void>;
  /** Pages drawn to images are sent one at a time; the main process builds and prints the document. */
  beginPrint(): Promise<string>;
  addPrintPage(job: string, bytes: Uint8Array, type: string, width: number, height: number): Promise<void>;
  /** With settings, prints straight to the named printer; without, the system's print dialog opens. */
  finishPrint(job: string, settings?: PrintJobSettings): Promise<void>;
  listPrinters(): Promise<PrinterList>;
  /** Opens the printer's own settings: Printing Preferences on Windows, Printers & Scanners on a Mac. */
  printerProperties(name: string): Promise<void>;
  cancelPrint(job: string): Promise<void>;
  /** Checks now (Help › Check for Updates) and answers once the check is done. */
  checkForUpdates(): Promise<UpdateState>;
  updateState(): Promise<UpdateState>;
  onUpdateState(cb: (state: UpdateState) => void): () => void;
  /** Restarts into a downloaded update; refused while documents have unsaved changes. */
  installUpdate(): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** null when `interactive` is false and the person has to sign in. */
  /** Signs in, or checks the sign-in covers these scopes; null when a sign-in window is needed and `interactive` is false. */
  microsoftToken(clientId: string, tenant: string, scopes: string[], interactive: boolean): Promise<DesktopAccount | null>;
  graphRequest(clientId: string, tenant: string, request: GraphRequest): Promise<GraphReply>;
  /** Projects on a folder this computer syncs; IDs only, never paths (apps/desktop/src/folderDrive.ts). */
  folder: DesktopFolders;
  /** The key for "Encrypt local data": made once, kept encrypted by the system key store. Absent where there is none. */
  localDataKey?: () => Promise<Uint8Array>;
  /** Experimental (read through desktop/embedHost.ts, only with its setting on): a document id the host assigns to a file it launched; its library entry and markups are kept under it instead of the hash of its bytes. */
  documentIdFor?(token: string): string | null;
  /** A certificate service (time stamp server, OCSP responder, revocation list) fetched by the main process (apps/desktop/src/pki.ts). */
  pkiFetch?(url: string, body?: Uint8Array, type?: string): Promise<Uint8Array>;
  /** The root CA certificates the desktop app knows (PEM, Mozilla's list as Node ships it). */
  pkiRoots?(): Promise<string[]>;
  /** Installed fonts (apps/desktop/src/fonts.ts): families with opaque ids per style, and a style's font file by id. */
  fonts?: {
    list(): Promise<{ family: string; styles: { id: string; style: string; bold: boolean; italic: boolean }[] }[]>;
    read(id: string): Promise<Uint8Array>;
  };
  /** Revu's settings folders on this computer, one per version, newest first: library files by opaque id and relative path (apps/desktop/src/revuSettings.ts). */
  revuSettings?: {
    scan(): Promise<{ version: string; files: { id: string; path: string; size: number }[] }[]>;
    read(id: string): Promise<Uint8Array>;
  };
  /** Smart cards and USB tokens through their PKCS#11 drivers (apps/desktop/src/token.ts). */
  tokens?: DesktopTokens;
  microsoftAccount(clientId: string): Promise<{ email: string; name: string } | null>;
  signOut(provider: 'microsoft'): Promise<void>;
  /** Whether the local assistant is listening, and the command an AI client should run. */
  assistantInfo(): Promise<AssistantInfo>;
  setAssistantEnabled(on: boolean): Promise<AssistantInfo>;
  onAssistantCall(cb: (call: AssistantCall) => void): () => void;
  replyAssistant(id: string, body: { result?: unknown; error?: string }): void;
  /** Tells the main process whether any open document has unsaved changes, so closing the window asks first. */
  /**
   * Opens a document in a new window, at the pointer. `contents` are its current bytes with markups,
   * for a document with changes or no file; otherwise the new window reads the file at `token`.
   */
  detachDocument?(token: string, name: string, contents: Uint8Array | null, dirty: boolean): Promise<boolean>;
  /** Collects (once) the contents of a document moved here from another window. */
  takeTransfer?(id: string): Promise<Uint8Array | null>;
  setUnsavedChanges?(on: boolean): void;
  /** The system's regional format (BCP 47), for Number Format › Match the system. */
  systemLocale?: string;
  /** Gives the main process the interface language's text for its dialogs (desktop/mainStrings.ts). */
  setInterfaceStrings?(strings: Record<string, string>): void;
  /** The hot folder's settle time and extra poll interval, in seconds (Preferences › Import/Export › Hot Folder). */
  setHotFolderTiming?(timing: { settleSeconds: number; pollSeconds: number }): void;
  /** Colour of the title-bar buttons' symbols (Windows), so they contrast with the active theme. */
  setTitleBarSymbols?(color: string): void;
  /** Experimental (read through desktop/embedHost.ts, only with its setting on; asked on every render, so it must be quick): refuses a command an embedding host cannot allow (one that rewrites a document its own records are linked to); null leaves the command as it was. */
  commandPolicy?(id: string): { disabledReason: string } | null;
  /** Closing the window while documents have unsaved changes: the page asks about each, then calls closeWindow. */
  onCloseRequest?(cb: () => void): () => void;
  /** Closes the window (or quits, when quitting started it) after the page dealt with unsaved changes. */
  closeWindow?(): void;
  /** Sync to Excel and Quantity Link on this computer (apps/desktop/src/excel.ts); absent where policy turns them off. */
  excel?: DesktopExcel;
  /** Review servers configured in the desktop app (apps/desktop/src/servers.ts). */
  servers?: DesktopServersBridge;
  /** Absent unless this computer can host and this build offers it. */
  host?: DesktopHostBridge;
  join?: DesktopJoinBridge;
  /** Says that this window holds changes that are nowhere else, so it must not be loaded again. */
  setHoldsOnlyCopy?(on: boolean): void;
}

export interface DesktopServerUser {
  id: string;
  email: string;
  name: string;
  role: 'user' | 'admin';
  isAdmin: boolean;
}

export interface DesktopServerInfo {
  origin: string;
  /** Set for a hosted server, whose address and so `origin` can change. */
  hostId: string | null;
  /** What a hosted server's computer calls itself. */
  name: string | null;
  preset: boolean;
  signedIn: boolean;
  user: DesktopServerUser | null;
  /** The pages were loaded before it was added, so they may not connect to it yet. */
  needsReload: boolean;
}

export interface DesktopServersState {
  servers: DesktopServerInfo[];
  selectedOrigin: string | null;
  managed: {
    allowedServers: string[] | null;
    presetServers: string[];
    canAdd: boolean;
  };
}

/** As DirectSignInError in the desktop app's directSignIn.ts. */
export type DesktopSignInError =
  | 'credentials'
  | 'code'
  | 'expired'
  | 'too-many'
  | 'unreachable'
  | 'wrong-computer'
  | 'off'
  | 'two-factor-unavailable'
  | 'interrupted'
  | 'failed';

export type DesktopSignInResult =
  | { user: DesktopServerUser }
  | { mfaRequired: true; challengeToken: string }
  | { error: DesktopSignInError };

export interface DesktopAccessTokenResult {
  accessToken: string;
  expiresAt: number;
  user: DesktopServerUser;
}

/**
 * Apart from `add`, `server` names one: an ordinary server by its origin, and a hosted one by
 * `host:<hostId>` (`storageKeyOf` in connect/serverAddress.ts). An address of a hosted one is refused.
 */
export interface DesktopServersBridge {
  list(): Promise<DesktopServersState>;
  add(origin: string): Promise<DesktopServersState>;
  remove(server: string): Promise<DesktopServersState>;
  select(server: string | null): Promise<DesktopServersState>;
  signIn(server: string): Promise<{ origin: string; user: DesktopServerUser }>;
  /** Email and password typed into the app, for a hosted server. Others answer 'off'. */
  signInDirect(server: string, email: string, password: string): Promise<DesktopSignInResult>;
  /** The two-factor step that `signInDirect` asked for. */
  signInCode(server: string, challengeToken: string, code: string): Promise<DesktopSignInResult>;
  signOut(server: string): Promise<void>;
  /** Where a hosted server is now, after a request to it got no answer. Null for other servers. */
  locate(server: string): Promise<{ origin: string } | null>;
  /** After connecting to a hosted server: the main process reads and keeps its name and addresses. */
  identify(server: string): Promise<DesktopServersState>;
  accessToken(server: string, forceRefresh?: boolean): Promise<DesktopAccessTokenResult | null>;
  reload(): Promise<void>;
}

/** As JoinProblem in the desktop app's join.ts. */
export type DesktopJoinProblem =
  | 'bad-link'
  | 'newer-link'
  | 'not-allowed'
  | 'address-in-use'
  | 'wrong-computer'
  | 'unreachable'
  | 'used'
  | 'expired'
  | 'turned-off'
  | 'not-found'
  | 'full'
  | 'too-many'
  | 'update-host'
  | 'email-mismatch'
  | 'account-exists'
  | 'password-short'
  | 'invalid-email'
  | 'invalid-name'
  | 'credentials'
  | 'code'
  | 'code-expired'
  | 'two-factor-unavailable'
  | 'lane'
  | 'no-project'
  | 'account-changed'
  | 'not-saved'
  | 'failed';

/** As JoinView in the desktop app's join.ts: where a join has got to. */
export type DesktopJoinView =
  | { step: 'none' }
  | { step: 'confirm'; computer: string; problem?: DesktopJoinProblem }
  | {
      step: 'invite';
      computer: string;
      project: string | null;
      email: string | null;
      hasAccount: boolean;
      current: { name: string; email: string } | null;
      problem?: DesktopJoinProblem;
    }
  | { step: 'used'; computer: string; problem?: DesktopJoinProblem }
  | { step: 'save'; computer: string; project: string | null; problem?: DesktopJoinProblem }
  | { step: 'code'; computer: string; project: string | null; problem?: DesktopJoinProblem }
  | { step: 'done'; computer: string; project: string | null; projectId: string | null; server: string; reload: boolean }
  | { step: 'failed'; computer: string | null; problem: DesktopJoinProblem };

/** Joining a workspace from an invite link. The app holds the link's token and any sign-in. */
export interface DesktopJoinBridge {
  state(): Promise<DesktopJoinView>;
  read(text: string): Promise<DesktopJoinView>;
  connect(): Promise<DesktopJoinView>;
  create(name: string, email: string, password: string): Promise<DesktopJoinView>;
  signIn(email: string, password: string): Promise<DesktopJoinView>;
  code(code: string): Promise<DesktopJoinView>;
  restart(): Promise<DesktopJoinView>;
  /** Saves what has been accepted, after that failed. */
  save(): Promise<DesktopJoinView>;
  accept(): Promise<DesktopJoinView>;
  cancel(): Promise<DesktopJoinView>;
  /** Loads the pages again so that they may connect. False, doing nothing, while anything is unsaved. */
  reload(): Promise<boolean>;
  /** A link was opened. */
  onChange(cb: (view: DesktopJoinView) => void): () => void;
}

/** A card driver: one of the common install paths found here, or a file picked in a native dialog. */
export interface TokenModule {
  id: string;
  name: string;
  added: boolean;
}

/** A certificate on an inserted card, and the key to sign with (`ref`, opaque to the page). */
export interface TokenCertificate {
  ref: string;
  label: string;
  token: string;
  module: string;
  certificate: Uint8Array;
  others: Uint8Array[];
  hasKey: boolean | null;
  pinPad: boolean;
}

export interface DesktopTokens {
  modules(): Promise<TokenModule[]>;
  /** A native dialog to pick a driver file; null when cancelled. */
  addModule(): Promise<TokenModule | null>;
  removeModule(id: string): Promise<void>;
  certificates(): Promise<{ certificates: TokenCertificate[]; problems: { module: string; problem: string }[] }>;
  /** The card signs `data` (hashed in the main process); `pin` is null on a reader with its own keypad. */
  sign(ref: string, hash: 'SHA-256' | 'SHA-384' | 'SHA-512', data: Uint8Array, pin: string | null): Promise<Uint8Array>;
}

/** Extras for a write into the open workbook (apps/desktop/src/excel.ts). */
export interface ExcelLiveOptions {
  /** The fingerprint the read gave: the write answers `changed`, and writes nothing, when the sheet no longer matches it. */
  stamp?: string;
  hideKey?: boolean;
  /** Write every text cell as text, never as the number or date Excel would read it as. */
  text?: boolean;
  /**
   * `refuse` takes nothing typed and `prompt` shows its message when a cell is selected; both are absent
   * in desktop apps from before edit hints. `rows`: runs of sheet rows (1-based, inclusive), every row
   * under the header when left out.
   */
  validations?: { col: number; type: 'list' | 'date' | 'number' | 'refuse' | 'prompt'; formula?: string; rows?: [number, number][]; message?: string; title?: string }[];
  /** Shaded blocks of the main sheet, by sheet row and column (1-based, inclusive). With them, the table's old shading and checks are cleared first. */
  shading?: { kind: 'locked' | 'lockedHead' | 'openHead'; rows: [number, number]; cols: [number, number] }[];
  /** Extra sheets to make very hidden. */
  hidden?: string[];
  /** A column of the main sheet whose cells link to their markups (1-based), and each data row's address ('' for none). */
  links?: { col: number; urls: string[] };
  /**
   * The sheet has columns of the person's own to the right of the table. Only the table's columns are
   * written; rows in `deleteRows` (1-based, highest first) are deleted first, and columns are inserted
   * or deleted at the table's right edge to go from `oldCols` to the new width. Always written through
   * Excel, so the person's formulas stay. Absent in desktop apps from before own columns were kept.
   */
  own?: { oldCols: number; deleteRows: number[]; keptRows: number };
  /** The xlsx is the workbook as read, with the sheets merged in (after a `merge` answer): the file is replaced when it keeps every sheet. */
  merged?: boolean;
}

export type ExcelRead = { kind: 'none' } | { kind: 'file'; bytes: Uint8Array } | { kind: 'live'; stamp: string; sheets: { name: string; rows: (string | number | boolean | null)[][] }[] };

/**
 * A register's rows for the client's own file: where they go on its sheet and what is written with
 * them (apps/web/src/sheetsync/clientFile.ts works it out, apps/desktop/src/excel.ts has Excel write
 * it into a copy of the file). Rows and columns count from 1, as Excel does.
 */
export interface ExcelFill {
  sheet: string;
  headerRow: number;
  /** The first row under the header, and how many rows are written from it. */
  firstRow: number;
  count: number;
  /** The columns that are written, each with one cell per row. */
  columns: { col: number; cells: (string | number)[] }[];
  /** The hidden column of row keys: its heading goes on the header row. */
  key: { col: number; label: string; cells: string[] };
  /** The table's first column. */
  firstCol: number;
  /** The first row under the header that already holds something (a sign-off block); 0 when there is none. Rows are inserted so that it is moved down, never written over. */
  below: number;
  /** Details written above the table. */
  cells: { row: number; col: number; value: string }[];
  /** The very hidden sheet an import reads. */
  hidden: { name: string; table: (string | number)[][] };
  /** Dropdowns and checks for the rows, set on a column only when the client's file has none there. */
  validations: { col: number; type: 'list' | 'date' | 'number'; formula?: string }[];
  /** Columns holding dates. */
  dates: number[];
  /** A column whose cells link to their comments: one address per row, '' for none. */
  links?: { col: number; urls: string[] };
}

/** Excel workbooks on this computer, by ID; the page never sees their paths. */
export interface DesktopExcel {
  /** A Save dialog for the workbook; null when cancelled. */
  pick(suggestedName: string): Promise<{ id: string; name: string } | null>;
  /**
   * Replaces the file, or writes the cells into it while it is open in Excel (`live`). `merge` (a Mac
   * or Linux, the workbook closed, with sheets of the person's own): the page reads the file, merges
   * the sheets into it and writes it again with `merged`.
   */
  write(id: string, xlsx: Uint8Array, table: (string | number)[][], extra?: { name: string; table: (string | number)[][] }[], live?: ExcelLiveOptions): Promise<'file' | 'live' | 'changed' | 'merge'>;
  /** Quantity Link: an Open dialog for a workbook of the person's own; null when cancelled. Absent in desktop apps from before Quantity Link. */
  pickExisting?(): Promise<{ id: string; name: string; bytes: Uint8Array } | null>;
  /** Sets the cells in the workbook while Excel has it open (`live`); `closed` writes nothing. A `hidden` cell's sheet (named `_redcolumn…`) is made very hidden, and added when missing. */
  setCells?(id: string, cells: { sheet: string; cell: string; value: number | string | null; hidden?: boolean }[]): Promise<'live' | 'closed'>;
  /** Replaces the closed workbook with the page's copy of it. `base` is the SHA-256 (hex) of the bytes the copy was made from: `changed` when the file is no longer those bytes, `open` when Excel has opened it since. */
  replace?(id: string, data: Uint8Array, base: string): Promise<'file' | 'changed' | 'open'>;
  /**
   * What the workbook holds now, for a two-way sync: nothing yet, the saved file, or the cells of
   * the workbook open in Excel. Absent in desktop apps from before two-way sync.
   */
  read?(id: string): Promise<ExcelRead>;
  /** An Open dialog for a client's register file; null when cancelled. Absent in desktop apps from before registers could fill one. */
  pickSource?(): Promise<{ id: string; name: string; bytes: Uint8Array } | null>;
  /** The client's file as it is now. */
  readSource?(id: string): Promise<Uint8Array>;
  /** Asks where to save, copies the client's file there and has Excel fill the copy in; null when cancelled. */
  fill?(sourceId: string, suggestedName: string, fill: ExcelFill): Promise<{ id: string; name: string } | null>;
  /** Opens the workbook in Excel. */
  open(id: string): Promise<void>;
  show(id: string): Promise<void>;
}

export interface DesktopStaplerFile {
  token: string;
  name: string;
  mtimeMs: number;
  size: number;
}

export interface DesktopStaplerBatch {
  mode: 'combine' | 'convert';
  files: DesktopStaplerFile[];
}

export interface DesktopStapler {
  pickFiles(): Promise<DesktopStaplerFile[] | null>;
  pickFolder(includeSubfolders: boolean): Promise<DesktopStaplerFile[] | null>;
  pickOutputDir(): Promise<{ token: string; name: string } | null>;
  writeOutput(
    target: { kind: 'source'; sourceToken: string } | { kind: 'dir'; dirToken: string },
    fileName: string,
    data: Uint8Array,
  ): Promise<{ token: string; name: string }>;
  takeLaunch(): Promise<DesktopStaplerBatch[]>;
  onLaunch(cb: (batches: DesktopStaplerBatch[]) => void): () => void;
}

export interface AssistantInfo {
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface AssistantCall {
  id: string;
  method: string;
  params: unknown;
}

declare global {
  interface Window {
    redcolumn?: RedcolumnDesktop;
  }
}

export const desktop = (): RedcolumnDesktop | null => (typeof window === 'undefined' ? null : window.redcolumn ?? null);
