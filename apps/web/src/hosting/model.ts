// What the hosting dialog shows, worked out from the state the main process sends and what has been
// done in the dialog. No React, so it runs under node --test.
import type { DesktopHostCheck, DesktopHostSetUpInput, DesktopHostState } from '../desktop/host';

export interface Flow {
  /** Where the person is while nothing is set up (plan 6.2, steps 1 and 2). Backups and the network step go after these. */
  stage: 'intro' | 'details';
  /** This dialog asked for setup and has not had the answer. */
  submitted: boolean;
  /** This dialog asked for setup at some point, so a running server is the end of it. */
  asked: boolean;
}

export type Screen = 'loading' | 'intro' | 'details' | 'progress' | 'done' | 'failed' | 'status';

export function screenFor(state: DesktopHostState | null, flow: Flow): Screen {
  if (!state) return 'loading';
  if (state.phase === 'downloading' || state.phase === 'setting-up') return 'progress';
  // Between setup and the first start the state says `stopped`; it is still one piece of work.
  if (flow.submitted) return 'progress';
  if (state.phase === 'failed') return 'failed';
  if (state.phase === 'not-set-up') return flow.stage;
  if (flow.asked && state.phase === 'running') return 'done';
  return 'status';
}

/** The start stopped at an update that no backup folder has been chosen for, and carries on once one is. */
export const waitsForFolder = (state: DesktopHostState): boolean => state.phase === 'failed' && state.updateRefused === 'no_folder';

export const PROGRESS_STEPS = ['program', 'database', 'account', 'start'] as const;

/** Which of PROGRESS_STEPS is under way. */
export function progressStep(state: DesktopHostState): number {
  if (state.phase === 'downloading') return 0;
  if (state.phase === 'setting-up') return state.step === 'database' ? 1 : state.step === 'account' ? 2 : 0;
  // Setup has finished: the server is being started.
  if (state.phase === 'starting' || state.phase === 'updating' || state.phase === 'running' || state.phase === 'stopped') return 3;
  return 0;
}

export function downloadPercent(state: DesktopHostState): number | null {
  const { received, total } = state.progress ?? {};
  if (state.phase !== 'downloading' || received === undefined || !total) return null;
  return Math.min(100, Math.max(0, Math.floor((received / total) * 100)));
}

export const notEnoughSpace = (check: DesktopHostCheck): boolean => check.freeBytes !== null && check.freeBytes < check.requiredBytes;

/** The free space to show: when it is short, rounded down, so that it never reads as enough. */
export function shownFreeBytes(free: number, required: number): number {
  const tenth = 1024 ** 3 / 10;
  return free < required ? Math.floor(free / tenth) * tenth : free;
}

export const canBegin = (check: DesktopHostCheck | null, agreed: boolean): boolean => !!check && !check.blocked && !notEnoughSpace(check) && agreed;

// The same rules as the main process (apps/desktop/src/host/limits.ts, which model.test.ts compares
// these with), so that they are told beside the field.
export const LIMITS = { computerName: 64, name: 200, email: 254, passwordMin: 8, passwordMax: 1000 } as const;
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
export const HIDDEN_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** What the form holds. The agreement to the terms is added when it is sent. */
export type Details = Omit<DesktopHostSetUpInput, 'termsAccepted'> & { again: string };
export type DetailField = keyof Details;
export type DetailError = 'missing' | 'too_long' | 'characters' | 'email' | 'short' | 'mismatch';

export function detailErrors(values: Details): Partial<Record<DetailField, DetailError>> {
  const errors: Partial<Record<DetailField, DetailError>> = {};
  const text = (field: 'displayName' | 'name' | 'email', max: number, refused: RegExp) => {
    const value = values[field].trim();
    if (!value) errors[field] = 'missing';
    else if (value.length > max) errors[field] = 'too_long';
    else if (refused.test(value)) errors[field] = 'characters';
  };
  text('displayName', LIMITS.computerName, HIDDEN_CHARACTERS);
  text('name', LIMITS.name, CONTROL_CHARACTERS);
  text('email', LIMITS.email, CONTROL_CHARACTERS);
  if (!errors.email && !/^[^\s@]+@[^\s@]+$/.test(values.email.trim())) errors.email = 'email';
  if (values.password.length < LIMITS.passwordMin) errors.password = 'short';
  else if (values.password.length > LIMITS.passwordMax) errors.password = 'too_long';
  if (!errors.password && values.again !== values.password) errors.again = 'mismatch';
  return errors;
}

/** What the status screen says hosting is doing (plan 6.3). `failed` has its own screen. */
export type StatusKind = 'hosting' | 'nobody' | 'starting' | 'recovering' | 'retrying' | 'updating' | 'stopping' | 'stopped';

export function statusKind(state: DesktopHostState): StatusKind {
  switch (state.phase) {
    case 'running':
    case 'backing-up':
      return state.people ? 'hosting' : 'nobody';
    case 'starting':
      return state.step === 'recovering' ? 'recovering' : state.step === 'waiting' ? 'retrying' : 'starting';
    case 'updating':
      return 'updating';
    case 'stopping':
      return 'stopping';
    default:
      return 'stopped';
  }
}

/** Whether there is something to stop, rather than to start. */
export const canStop = (state: DesktopHostState): boolean => ['running', 'backing-up', 'starting', 'updating'].includes(state.phase);

/** A new password, typed twice. */
export function newPasswordErrors(password: string, again: string): Partial<Record<'password' | 'again', DetailError>> {
  const { password: wrong, again: unlike } = detailErrors({ displayName: 'x', name: 'x', email: 'x@x', password, again });
  return { ...(wrong && { password: wrong }), ...(unlike && { again: unlike }) };
}

/** A new account, under the rules of first setup. */
export function createErrors({ name, email, password, again }: { name: string; email: string; password: string; again: string }): Partial<Record<'name' | 'email' | 'password' | 'again', DetailError>> {
  const { displayName: _none, ...errors } = detailErrors({ displayName: 'x', name, email, password, again });
  return errors;
}
