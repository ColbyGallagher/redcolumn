// "Only this computer for now": kept on this computer, and taken back when the person makes an invite,
// which needs the network.
import { useSyncExternalStore } from 'react';

const KEY = 'redcolumn.hosting.onlyThisComputer';
const listeners = new Set<() => void>();

const read = (): boolean => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
};

export function setOnlyThisComputer(chosen: boolean): void {
  try {
    if (chosen) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // Storage refused: the notice stays, which is the safe side.
  }
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
};

export const useOnlyThisComputer = (): boolean => useSyncExternalStore(subscribe, read, () => false);
