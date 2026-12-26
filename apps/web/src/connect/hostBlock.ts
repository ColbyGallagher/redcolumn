/*
 * The `host` block of a hosted server's /config.json. It comes from another computer: its name is
 * shown and never trusted to say which computer that is, which only the key the app holds does. The
 * same rules as the desktop app's hostBlock.ts, which this package cannot import.
 */

/** Control, format (which includes the direction overrides), surrogate and line separator characters. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MAX_NAME = 64;
const MAX_ADDRESSES = 8;

export interface HostBlock {
  id: string;
  name: string | null;
  /** As the server listed them: whoever uses one checks it (joinLink.ts). */
  addresses: string[];
}

/** The block, or null when it is not about the server kept under `storageKey` (`host:<hostId>`). */
export function parseHostBlock(value: unknown, storageKey: string): HostBlock | null {
  if (!value || typeof value !== 'object') return null;
  const { id, name, addresses } = value as Record<string, unknown>;
  if (typeof id !== 'string' || `host:${id}` !== storageKey) return null;
  const shown = typeof name === 'string' && !UNSEEN.test(name) ? name.trim() : '';
  return {
    id,
    name: shown && [...shown].length <= MAX_NAME ? shown : null,
    addresses: (Array.isArray(addresses) ? addresses : []).filter((a): a is string => typeof a === 'string').slice(0, MAX_ADDRESSES),
  };
}
