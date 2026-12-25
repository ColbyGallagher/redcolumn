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

export const canBegin = (check: DesktopHostCheck | null, agreed: boolean): boolean => !!check && !check.blocked && !notEnoughSpace(check) && agreed;

export type DetailField = keyof DesktopHostSetUpInput | 'again';
export type DetailError = 'missing' | 'too_long' | 'email' | 'short' | 'mismatch';

/** The same rules as the main process (apps/desktop/src/host/bridge.ts), so that they are told beside the field. */
export function detailErrors(values: DesktopHostSetUpInput & { again: string }): Partial<Record<DetailField, DetailError>> {
  const errors: Partial<Record<DetailField, DetailError>> = {};
  const text = (field: 'displayName' | 'name' | 'email', max: number) => {
    if (!values[field].trim()) errors[field] = 'missing';
    else if (values[field].length > max) errors[field] = 'too_long';
  };
  text('displayName', 100);
  text('name', 200);
  text('email', 254);
  if (!errors.email && !/^[^\s@]+@[^\s@]+$/.test(values.email.trim())) errors.email = 'email';
  if (values.password.length < 8) errors.password = 'short';
  else if (values.password.length > 1000) errors.password = 'too_long';
  if (!errors.password && values.again !== values.password) errors.again = 'mismatch';
  return errors;
}
