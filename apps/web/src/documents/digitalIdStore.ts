import { msg } from '@nb/i18n';

/**
 * The Digital IDs kept on this device and the certificates trusted to identify signers, kept apart
 * from digitalIds.ts so that listing them does not load the signing library (node-forge).
 */

export interface DigitalIdRecord {
  id: string;
  /** PKCS#12, base64, protected by the ID's password. Empty for an ID on a card. */
  p12: string;
  /**
   * On a smart card or USB token, or in the system's own store (`store`: the macOS Keychain or the
   * Windows certificate store): its key's reference (apps/desktop/src/token.ts, osStore.ts) and the
   * certificate chain (DER, base64).
   */
  token?: { ref: string; label: string; pinPad: boolean; chain: string[]; store?: 'keychain' | 'windows' };
  /** For lists, without unlocking. */
  name: string;
  email: string;
  org: string;
  issuer: string;
  notAfter: number;
  fingerprint: string;
  selfSigned: boolean;
  createdAt: number;
}

// --- Stored IDs and trusted certificates ---------------------------------------------------------

const IDS_KEY = 'nb.digitalIds';
const TRUST_KEY = 'nb.trustedCertificates';

function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback;
  } catch {
    return fallback;
  }
}

// What is stored is public certificate details and the PKCS#12, which its own password encrypts; never a key or password in the clear.
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    throw new Error(msg('The browser did not allow saving on this device'));
  }
}

export const digitalIds = {
  list: (): DigitalIdRecord[] => read<DigitalIdRecord[]>(IDS_KEY, []),
  /** Replaces an ID with the same certificate of the same kind: a .p12 and the same certificate on a card are both kept. */
  add(r: DigitalIdRecord) {
    write(IDS_KEY, [...digitalIds.list().filter((x) => x.fingerprint !== r.fingerprint || !!x.token !== !!r.token), r]);
  },
  remove(id: string) {
    write(IDS_KEY, digitalIds.list().filter((x) => x.id !== id));
  },
  /** Certificates trusted to identify signers (by SHA-256 fingerprint); your own IDs always are. */
  trusted: (): string[] => [...new Set([...read<string[]>(TRUST_KEY, []), ...digitalIds.list().map((r) => r.fingerprint)])],
  trust(fingerprint: string) {
    write(TRUST_KEY, [...new Set([...read<string[]>(TRUST_KEY, []), fingerprint])]);
  },
  /** The certificates trusted by hand (not counting your own IDs), for backing up. */
  trustedByHand: (): string[] => read<string[]>(TRUST_KEY, []),
};

/** A backup of this device's Digital IDs (each still locked by its own password) and trusted certificates. */
export interface IdBackup {
  app: 'RedColumn';
  kind: 'digital-ids' | 'trusted-identities';
  ids?: DigitalIdRecord[];
  trusted?: string[];
}

/** Restores a backup into this device's IDs or trusted certificates; returns how many were added. */
export function restoreIdBackup(json: string, kind: IdBackup['kind']): number {
  const b = JSON.parse(json) as Partial<IdBackup>;
  if (b.app !== 'RedColumn' || b.kind !== kind) throw new Error(kind === 'digital-ids' ? msg('This is not a Digital IDs backup.') : msg('This is not a trusted identities backup.'));
  if (kind === 'digital-ids') {
    // By certificate and kind, as digitalIds.add: a card ID for the same certificate does not stand in for its .p12.
    const kindOf = (r: DigitalIdRecord) => `${r.fingerprint}\u0000${r.token ? 'card' : 'p12'}`;
    const have = new Set(digitalIds.list().map(kindOf));
    const add = (b.ids ?? []).filter((r) => r && typeof r.p12 === 'string' && typeof r.fingerprint === 'string' && !have.has(kindOf(r)));
    for (const r of add) digitalIds.add(r);
    return add.length;
  }
  const have = new Set(digitalIds.trustedByHand());
  const add = (b.trusted ?? []).filter((f) => typeof f === 'string' && /^[0-9a-f:]+$/i.test(f) && !have.has(f));
  for (const f of add) digitalIds.trust(f);
  return add.length;
}
