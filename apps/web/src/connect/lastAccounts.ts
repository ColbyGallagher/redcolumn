// The email last signed in to each server, for the list of servers to choose from once signed out.
const KEY = 'rc.lastAccounts';

type Held = Pick<Storage, 'getItem' | 'setItem'>;

const device = (): Held | null => (typeof localStorage === 'undefined' ? null : localStorage);

function read(storage: Held): Record<string, string> {
  try {
    const kept: unknown = JSON.parse(storage.getItem(KEY) ?? '{}');
    return kept && typeof kept === 'object' ? (kept as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function lastAccount(server: string, storage = device()): string | null {
  const email = storage ? read(storage)[server] : null;
  return typeof email === 'string' ? email : null;
}

/** Null forgets it, as when the server is taken off the list. */
export function keepAccount(server: string, email: string | null, storage = device()): void {
  if (!storage) return;
  const all = read(storage);
  if ((all[server] ?? null) === email) return;
  if (email === null) delete all[server];
  else all[server] = email;
  try {
    storage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage may be full or blocked. The list then shows no email.
  }
}
