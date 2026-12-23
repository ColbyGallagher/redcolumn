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

export type AnsweringResult = { result: 'match'; addresses: HostAddress[] } | { result: Exclude<ProbeResult, 'match'> };

/**
 * Tries every address at once and returns those where the key answered, in the order given; it takes
 * no longer than one probe's time limit. If none did, a wrong key is reported before the rest. For
 * adding a server, and for finding another address when the one in use stops answering.
 */
export async function probeAnswering(addresses: readonly HostAddress[], hostId: string, options: ProbeOptions = {}): Promise<AnsweringResult> {
  const results = await Promise.all(addresses.map((address) => probeHost(address, hostId, options)));
  const answering = addresses.filter((_, i) => results[i] === 'match');
  if (answering.length) return { result: 'match', addresses: answering };
  return { result: results.includes('wrong-key') ? 'wrong-key' : results.includes('not-tls') ? 'not-tls' : 'unreachable' };
}
