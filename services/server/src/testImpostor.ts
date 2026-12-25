// Stands where a database should be and asks for the password, or lets a client in unasked.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

export const IMPOSTORS = ['clear', 'md5', 'trust', 'unproved', 'early-final', 'forged', 'unknown'] as const;
export type Impostor = (typeof IMPOSTORS)[number];

function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

function authentication(code: number, rest: Buffer = Buffer.alloc(0)): Buffer {
  const value = Buffer.alloc(4);
  value.writeInt32BE(code);
  return message('R', Buffer.concat([value, rest]));
}

const ready = message('Z', Buffer.from('I'));
/** The codes libpq opens with, to ask for encryption. pg does not ask unless told to. */
const ENCRYPTION_REQUESTS = [80877103, 80877104];

/** A port that passes to the database at `databaseUrl` until told to become something else. */
export async function databaseProxy(databaseUrl: string) {
  const real = new URL(databaseUrl);
  /** `frozen`: connections stay open and take every byte, and nothing is ever answered or closed. */
  let mode: Impostor | 'real' | 'gone' | 'frozen' = 'real';
  /** What an impostor was sent after the opening message. */
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  let next: { mode: Impostor | 'frozen'; sent: (chunk: Buffer) => boolean } | null = null;
  // Half open, so that a frozen database does not answer a client's goodbye by ending too.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('end', () => void (mode !== 'frozen' && socket.end()));
    // Reading, so that nothing sent backs up.
    if (mode === 'frozen') return void socket.resume();
    if (mode === 'gone') return void socket.destroy();
    if (mode === 'real') {
      const upstream = connect(Number(real.port), real.hostname);
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => void (mode !== 'frozen' && socket.destroy()));
      upstream.on('data', (chunk: Buffer) => void (mode !== 'frozen' && socket.write(chunk)));
      socket.on('data', (chunk: Buffer) => {
        if (next?.sent(chunk)) mode = next.mode;
        if (mode !== 'frozen') upstream.write(chunk);
      });
      return;
    }
    const asked = mode;
    let messages = 0;
    socket.on('data', (chunk: Buffer) => {
      if (chunk.length === 8 && ENCRYPTION_REQUESTS.includes(chunk.readInt32BE(4))) return void socket.write('N');
      if (messages++ === 0) {
        if (asked === 'clear') socket.write(authentication(3));
        else if (asked === 'md5') socket.write(authentication(5, randomBytes(4)));
        else if (asked === 'trust') socket.write(Buffer.concat([authentication(0), ready]));
        else if (asked === 'unknown') socket.write(authentication(99));
        else if (asked === 'early-final') socket.write(Buffer.concat([authentication(12, Buffer.from('v=none')), authentication(0), ready]));
        else socket.write(authentication(10, Buffer.from('SCRAM-SHA-256\0\0')));
        return;
      }
      received.push(chunk);
      // Anything after its sign-in means the client took it for a database: hanging up makes the
      // test fail instead of wait.
      if ((asked === 'forged' && messages > 3) || (asked === 'unproved' && messages > 2)) return void socket.destroy();
      // A real client that gave something away waits for an answer: hanging up lets its test fail.
      if (asked === 'clear' || asked === 'md5' || asked === 'trust') socket.destroy();
      // Lets the client in without proving that it knows the password.
      if (asked === 'unproved' && messages === 2) socket.write(Buffer.concat([authentication(0), ready]));
      if (asked !== 'forged') return;
      // Goes through the whole of SCRAM, not knowing the password, and signs with something else.
      if (messages === 2) {
        const nonce = /r=([^,\0]+)/.exec(chunk.toString('latin1'))![1]!;
        const salt = randomBytes(16).toString('base64');
        socket.write(authentication(11, Buffer.from(`r=${nonce}${randomBytes(18).toString('base64')},s=${salt},i=4096`)));
      } else if (messages === 3) {
        const signature = createHash('sha256').update('not the signature').digest('base64');
        socket.write(authentication(12, Buffer.from(`v=${signature}`)));
        // Waits, so that the refusal of the signature is what stops the client, then lets it in anyway.
        setTimeout(() => socket.writable && socket.write(Buffer.concat([authentication(0), ready])), 50);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    received,
    /** Once a client has sent `marker`, every later connection is met by `impostor`. */
    becomeAfter(marker: string, impostor: Impostor | 'frozen') {
      next = { mode: impostor, sent: (chunk) => chunk.includes(marker) };
    },
    become(to: Impostor | 'real' | 'gone' | 'frozen') {
      next = null;
      mode = to;
      if (to !== 'frozen') for (const socket of sockets) socket.destroy();
    },
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
    /** It was sent neither the password nor a query. */
    assertNothingGiven(asked: Impostor) {
      const sent = Buffer.concat(received);
      assert.ok(!sent.includes(real.password), `${asked} got the password`);
      // Only an offer of SCRAM is answered, with SCRAM's own two messages.
      if (asked !== 'unproved' && asked !== 'forged') assert.equal(sent.length, 0, `${asked}: ${sent.toString('latin1')}`);
      else assert.ok(!sent.includes('SELECT'), sent.toString('latin1'));
    },
  };
}
