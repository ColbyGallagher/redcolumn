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
}

export interface FakeOptions {
  state?: Record<string, unknown>;
  check?: Record<string, unknown>;
}

function install({ state: first, check }: Required<FakeOptions>) {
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
  Object.assign(window, {
    __hostFake: {
      calls,
      emit,
      finishSetUp(next: Record<string, unknown>) {
        emit(next);
        finish?.(next);
      },
    },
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
      start: answer('start', { phase: 'running', people: 0, connections: 0 }),
      stop: answer('stop', first.phase === 'not-set-up' ? { phase: 'not-set-up' } : { phase: 'stopped' }),
      retry: answer('retry', first.phase === 'not-set-up' ? { phase: 'not-set-up' } : { phase: 'running', people: 0, connections: 0 }),
      openLogs: async () => void calls.push(['openLogs']),
      connect: answer('connect', { phase: 'running', people: 0, connections: 0, ownHost: 'connected' }),
      settings: async () => settings,
      setKeepAwake: async (on: boolean) => {
        calls.push(['setKeepAwake', on]);
        return (settings = { ...settings, keepAwake: on });
      },
      setStartAtSignIn: async (on: boolean) => {
        calls.push(['setStartAtSignIn', on]);
        return (settings = { ...settings, startAtSignIn: on });
      },
      takeRequest: async () => {
        const was = asked;
        asked = null;
        return was;
      },
      onRequest: () => () => {},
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
    },
  });
}

const CHECK = { freeBytes: 50 * 1024 ** 3, requiredBytes: 5 * 1024 ** 3, downloadBytes: 27 * 1024 ** 2, blocked: null, computerName: 'STUDIO-PC' };

/** Reloads the app with the stand-in in place. */
export async function installFakeHost(app: App, { state = { phase: 'not-set-up' }, check = {} }: FakeOptions = {}): Promise<void> {
  await app.page.addInitScript(install, { state, check: { ...CHECK, ...check } });
  await app.page.reload();
  await app.page.waitForSelector('.menubar');
  await app.page.waitForFunction(() => !!window.__nb?.commands);
}

export const hostCalls = (app: App) => app.page.evaluate(() => (window as unknown as { __hostFake: FakeHost }).__hostFake.calls);
export const emitHost = (app: App, state: Record<string, unknown>) => app.page.evaluate((s) => (window as unknown as { __hostFake: FakeHost }).__hostFake.emit(s), state);
export const finishSetUp = (app: App, state: Record<string, unknown>) => app.page.evaluate((s) => (window as unknown as { __hostFake: FakeHost }).__hostFake.finishSetUp(s), state);
