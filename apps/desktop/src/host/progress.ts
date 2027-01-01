// The steps of setting hosting up and of starting it, and how far they have got: what the hosting window
// lists while it waits. Worked out from what hosting reports, never from the time taken. No Electron
// imports, so it runs under node --test.
import type { HostState } from './controller';

export type StepId = 'program' | 'database' | 'check' | 'update' | 'server' | 'account' | 'signin';
/** `attention`: the person has something to do there. */
export type StepMark = 'todo' | 'current' | 'done' | 'attention' | 'failed';
export interface HostRun {
  kind: 'setup' | 'start';
  steps: { id: StepId; mark: StepMark }[];
}

export interface Seen {
  phase: HostState['phase'];
  step?: HostState['step'];
  /** How signing this app in to its own server stands (bridge.ts). */
  ownHost?: string;
  /** Why the update was not made, after a start that stopped at it. */
  updateRefused?: string;
}

const SETUP: StepId[] = ['program', 'database', 'account', 'server', 'signin'];
const START: StepId[] = ['database', 'check', 'server', 'signin'];

/** The step a state is at; `null` where it is at none. */
function stepOf(kind: HostRun['kind'], { phase, step }: Seen): StepId | null {
  switch (phase) {
    case 'downloading':
      return 'program';
    case 'setting-up':
      return step === 'account' ? 'account' : step === 'database' ? 'database' : 'program';
    case 'starting':
      if (kind === 'setup') return 'server';
      return step === 'recovering' || step === 'checking' ? 'check' : step === 'server' ? 'server' : 'database';
    case 'updating':
      return kind === 'setup' || step === 'server' ? 'server' : 'update';
    case 'running':
    case 'backing-up':
      return 'signin';
    default:
      return null;
  }
}

export class StartRun {
  private kind: HostRun['kind'] | null = null;
  private at: StepId = 'database';
  private readonly extra = new Set<StepId>();
  /** The database program is being looked at or installed, on a start. */
  private installing = false;
  /** A step has been reported since the run began. */
  private under = false;
  /** Every step has been done: what happens to the sign-in afterwards is not part of it. */
  private finished = false;

  private readonly signIn: boolean;

  /** `signIn`: whether this app signs in to its own server at all. */
  constructor(signIn = true) {
    this.signIn = signIn;
  }

  begin(kind: HostRun['kind']): void {
    this.kind = kind;
    this.at = kind === 'setup' ? 'program' : 'database';
    this.extra.clear();
    this.installing = false;
    this.under = false;
    this.finished = false;
  }

  clear(): void {
    this.kind = null;
  }

  observe(seen: Seen): HostRun | undefined {
    const { phase } = seen;
    const working = phase === 'downloading' || phase === 'setting-up' || phase === 'starting' || phase === 'updating';
    // Started again by itself, after a crash: a run of its own.
    if (working && (!this.kind || (this.under && this.at === 'signin'))) this.begin(phase === 'downloading' || phase === 'setting-up' ? 'setup' : 'start');
    if (!this.kind) return undefined;
    if (phase === 'stopping' || (this.under && (phase === 'stopped' || phase === 'not-set-up'))) {
      this.clear();
      return undefined;
    }
    // It has no step of its own on a start until it is what failed: most starts only look at it.
    const installFailed = phase === 'failed' && this.installing;
    if (phase !== 'failed') this.installing = this.kind === 'start' && phase === 'starting' && seen.step === 'installing';
    const step = installFailed ? 'program' : stepOf(this.kind, seen);
    // Not begun yet, as far as hosting has said.
    if (step) {
      this.at = step;
      this.under = true;
      if (step === 'program' || step === 'update') this.extra.add(step);
    }
    const ids = (this.kind === 'setup' ? SETUP : withExtra(this.extra)).filter((id) => this.signIn || id !== 'signin');
    const signedIn = seen.ownHost === 'connected';
    const done = step === 'signin' && (signedIn || !this.signIn);
    if (step === 'signin' && !done && this.finished) {
      this.clear();
      return undefined;
    }
    this.finished ||= done;
    const at = done ? ids.length : ids.indexOf(this.at);
    // With no folder for the backup, nothing has failed: the person has one to choose.
    const mark = phase === 'failed' ? (seen.updateRefused === 'no_folder' && this.at === 'update' ? 'attention' : 'failed') : step === 'signin' && seen.ownHost && seen.ownHost !== 'connecting' ? 'attention' : 'current';
    return { kind: this.kind, steps: ids.map((id, index) => ({ id, mark: index < at ? 'done' : index === at ? mark : 'todo' })) };
  }
}

function withExtra(extra: ReadonlySet<StepId>): StepId[] {
  const ids: StepId[] = [...START];
  if (extra.has('program')) ids.unshift('program');
  if (extra.has('update')) ids.splice(ids.indexOf('server'), 0, 'update');
  return ids;
}
