// The least of the PostgreSQL protocol: a SCRAM sign-in to 127.0.0.1 and a plain query.
//
// The sign-in is SCRAM-SHA-256 and nothing else, so the password itself never leaves this process,
// and the other end has to prove that it holds the password's verifier, which only the cluster made
// with that password (or a copy of it) does.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import { HostError } from './config';

export const DATABASE_USER = 'redcolumn';

/** PostgreSQL uses 4096 unless told otherwise. More than the limit would hold up the app. */
const ITERATIONS = { min: 4096, max: 600_000 };

const hmac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();

const int32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
};

const frame = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);

export interface Session {
  query(sql: string): Promise<(string | null)[][]>;
  close(): void;
}

/**
 * Connects to 127.0.0.1 and signs in. Any other request for the password, or a server that cannot
 * prove it knows it, is `not_our_database`. `timeoutMs` is for the whole sign-in; after it, for a
 * server that sends nothing at all.
 */
export async function openSession(port: number, password: string, database: string, timeoutMs = 60_000): Promise<Session> {
  const socket = net.connect({ host: '127.0.0.1', port });
  const giveUp = () => void socket.destroy(new Error('timed out'));
  // A server that sends a little now and then is never idle, so this limit counts from the start.
  const limit = setTimeout(giveUp, timeoutMs);
  socket.setTimeout(timeoutMs, giveUp);
  socket.on('error', () => undefined);
  const chunks = socket[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);

  const read = async (): Promise<{ type: string; body: Buffer }> => {
    for (;;) {
      if (buffer.length >= 5) {
        const length = buffer.readInt32BE(1);
        if (length < 4 || length > 1 << 20) throw new HostError('not_our_database', 'not the PostgreSQL protocol');
        if (buffer.length > length) {
          const message = { type: String.fromCharCode(buffer[0]!), body: buffer.subarray(5, length + 1) };
          buffer = buffer.subarray(length + 1);
          return message;
        }
      }
      const next = await chunks.next().catch(() => ({ done: true, value: undefined }));
      if (next.done) throw new HostError('database_unreachable');
      buffer = Buffer.concat([buffer, next.value as Buffer]);
    }
  };

  const serverError = (body: Buffer) => {
    // Only the SQLSTATE, and only if it looks like one: the rest can quote names and values.
    const sent = body.toString().split('\0').find((part) => part.startsWith('C'))?.slice(1) ?? '';
    const state = /^[0-9A-Z]{5}$/.test(sent) ? sent : '';
    return new HostError(state === '28P01' || state === '28000' ? 'not_our_database' : 'database_failed', state);
  };

  /** The next authentication message, which must be of this kind. */
  const authentication = async (kind: number): Promise<string> => {
    const { type, body } = await read();
    if (type === 'E') throw serverError(body);
    if (type !== 'R' || body.length < 4 || body.readInt32BE(0) !== kind) throw new HostError('not_our_database', 'unexpected sign-in step');
    return body.subarray(4).toString();
  };

  try {
    const startup = Buffer.concat([int32(196608), Buffer.from(`user\0${DATABASE_USER}\0database\0${database}\0\0`)]);
    socket.write(Buffer.concat([int32(startup.length + 4), startup]));

    if (!(await authentication(10)).split('\0').includes('SCRAM-SHA-256')) throw new HostError('not_our_database', 'no SCRAM');
    const nonce = randomBytes(18).toString('base64');
    const first = `n=,r=${nonce}`;
    socket.write(frame('p', Buffer.concat([Buffer.from('SCRAM-SHA-256\0'), int32(first.length + 3), Buffer.from(`n,,${first}`)])));

    const challenge = await authentication(11);
    const parts = /^r=([^,]+),s=([^,]+),i=(\d{1,7})$/.exec(challenge);
    // The server's nonce is ours with its own part added.
    if (!parts || !parts[1]!.startsWith(nonce) || parts[1] === nonce) throw new HostError('not_our_database', 'bad challenge');
    const iterations = Number(parts[3]);
    if (iterations < ITERATIONS.min || iterations > ITERATIONS.max) throw new HostError('not_our_database', 'bad challenge');
    const salted = pbkdf2Sync(password, Buffer.from(parts[2]!, 'base64'), iterations, 32, 'sha256');
    const clientKey = hmac(salted, 'Client Key');
    const unproved = `c=biws,r=${parts[1]}`;
    const signed = `${first},${challenge},${unproved}`;
    const signature = hmac(createHash('sha256').update(clientKey).digest(), signed);
    const proof = Buffer.from(clientKey.map((byte, i) => byte ^ signature[i]!));
    socket.write(frame('p', Buffer.from(`${unproved},p=${proof.toString('base64')}`)));

    const proved = Buffer.from((await authentication(12)).replace(/^v=/, ''), 'base64');
    const expected = hmac(hmac(salted, 'Server Key'), signed);
    if (proved.length !== expected.length || !timingSafeEqual(proved, expected)) throw new HostError('not_our_database', 'the server does not know the password');
    await authentication(0);

    for (;;) {
      const { type, body } = await read();
      if (type === 'E') throw serverError(body);
      if (type === 'Z') break;
    }
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    clearTimeout(limit);
  }

  return {
    async query(sql) {
      socket.write(frame('Q', Buffer.from(`${sql}\0`)));
      const rows: (string | null)[][] = [];
      let failed: HostError | null = null;
      for (;;) {
        const { type, body } = await read();
        if (type === 'E') failed = serverError(body);
        if (type === 'Z') break;
        if (type !== 'D') continue;
        const row: (string | null)[] = [];
        let at = 2;
        for (let column = body.readInt16BE(0); column > 0; column--) {
          const length = body.readInt32BE(at);
          at += 4;
          row.push(length < 0 ? null : body.toString('utf8', at, at + length));
          at += Math.max(0, length);
        }
        rows.push(row);
      }
      if (failed) throw failed;
      return rows;
    },
    close() {
      socket.end(frame('X', Buffer.alloc(0)));
    },
  };
}
