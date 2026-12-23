/**
 * Asks a computer which key it has, before Chromium contacts it: Chromium keeps a refusal for half
 * an hour and reports only a general failure. Only the TLS handshake is made. No application data
 * is ever sent, and the connection is dropped as soon as the key has been read.
 */
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import { spkiPin } from './host/certificate';
import type { HostAddress } from './pins';

export type ProbeResult = 'match' | 'wrong-key' | 'unreachable' | 'not-tls';

export interface ProbeOptions {
  /** For the whole attempt: name lookup, connection and handshake. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

const PROBE_TIMEOUT_MS = 5000;
/** How long one candidate has alone before the next is tried beside it. */
const STAGGER_MS = 250;

/** Connects to one address and compares its key with `hostId`. Never rejects. */
export function probeHost({ host, port }: HostAddress, hostId: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const { timeoutMs = PROBE_TIMEOUT_MS, signal } = options;
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve('unreachable');
    let connected = false;
    let socket: ReturnType<typeof connect> | undefined;
    const finish = (result: ProbeResult) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      socket?.destroy();
      resolve(result);
    };
    const abort = () => finish('unreachable');
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort);
    try {
      // A hosted server's certificate is self-signed, so no certificate authority can vouch for it.
      // rejectUnauthorized is off only so the handshake completes; the key is checked against the
      // pin at once, and nothing is ever written to this socket. The handshake itself still proves
      // that the other end holds the private key.
      socket = connect({ host, port, servername: isIP(host) ? undefined : host, minVersion: 'TLSv1.2', rejectUnauthorized: false });
      socket.once('connect', () => (connected = true));
      socket.once('secureConnect', () => {
        try {
          const certificate = socket!.getPeerX509Certificate();
          finish(certificate && spkiPin(certificate.raw) === hostId ? 'match' : 'wrong-key');
        } catch {
          finish('wrong-key');
        }
      });
      // Kept (on, not once): a later error on the destroyed socket must not be left unhandled.
      socket.on('error', (err: NodeJS.ErrnoException) => {
        // Something answered, but not with TLS.
        const notTls = connected && /^(ERR_SSL_|EPROTO)/.test(err.code ?? '');
        finish(notTls ? 'not-tls' : 'unreachable');
      });
      socket.once('close', () => finish('unreachable'));
    } catch {
      finish('unreachable');
    }
  });
}

export type CandidatesResult = { result: 'match'; address: HostAddress } | { result: Exclude<ProbeResult, 'match'> };

/**
 * Tries the addresses in order, each starting when the one before has failed or after a short head
 * start, and returns the first with the right key. A wrong key does not stop the others: the address
 * may belong to another computer on this network. It is what gets reported if none matches.
 */
export function probeCandidates(
  addresses: readonly HostAddress[],
  hostId: string,
  options: ProbeOptions & { staggerMs?: number; probe?: typeof probeHost } = {},
): Promise<CandidatesResult> {
  const { staggerMs = STAGGER_MS, probe = probeHost, timeoutMs, signal } = options;
  return new Promise((resolve) => {
    const stop = new AbortController();
    const results = new Set<ProbeResult>();
    let started = 0;
    let finished = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (outcome: CandidatesResult) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      stop.abort();
      resolve(outcome);
    };
    const abort = () => done({ result: 'unreachable' });
    const failed = () => done({ result: results.has('wrong-key') ? 'wrong-key' : results.has('not-tls') ? 'not-tls' : 'unreachable' });
    const next = () => {
      clearTimeout(timer);
      const address = addresses[started];
      if (!address || stop.signal.aborted) return;
      started++;
      if (started < addresses.length) timer = setTimeout(next, staggerMs);
      void probe(address, hostId, { timeoutMs, signal: stop.signal })
        .catch((): ProbeResult => 'unreachable')
        .then((result) => {
          if (stop.signal.aborted) return;
          if (result === 'match') return done({ result, address });
          results.add(result);
          if (++finished === addresses.length) failed();
          else next();
        });
    };
    if (signal?.aborted || !addresses.length) return abort();
    signal?.addEventListener('abort', abort);
    next();
  });
}
