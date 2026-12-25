// For the tests: a server that speaks enough of the PostgreSQL protocol to sign in to.
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import net from 'node:net';

export const PASSWORD = 'correct-horse-battery-staple-0123456789';

export interface Behaviour {
  password?: string;
  sign?: 'scram' | 'cleartext' | 'md5' | 'trust' | 'forged' | 'error' | 'foreign-nonce' | 'same-nonce' | 'too-long' | 'trickle';
  iterations?: number;
  /** The code field of the error that `error` sends. */
  errorCode?: string;
  databases?: string[];
}

const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const frame = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const auth = (kind: number, text = '') => frame('R', int32(kind), Buffer.from(text));
const hmac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();

export async function fakeServer(port: number, behaviour: Behaviour = {}) {
  const received: Buffer[] = [];
  const queries: string[] = [];
  const sign = behaviour.sign ?? 'scram';
  const databases = behaviour.databases ?? [];
  const salt = Buffer.from('salt-of-sixteen!');
  const iterations = behaviour.iterations ?? 4096;
  const salted = pbkdf2Sync(behaviour.password ?? PASSWORD, salt, Math.min(iterations, 700_000), 32, 'sha256');
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const server = net.createServer((socket) => {
    let step = 0;
    let first = '';
    let challenge = '';
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      received.push(data);
      if (step === 0) {
        step = 1;
        if (sign === 'error') socket.write(frame('E', Buffer.from(`SFATAL\0C${behaviour.errorCode ?? '57P03'}\0Msecret detail\0\0`)));
        else if (sign === 'trust') socket.write(Buffer.concat([auth(0), frame('Z', Buffer.from('I'))]));
        else if (sign === 'cleartext') socket.write(auth(3));
        else if (sign === 'md5') socket.write(auth(5, 'salt'));
        else if (sign === 'too-long') socket.write(Buffer.concat([Buffer.from('R'), int32((1 << 20) + 1)]));
        else if (sign === 'trickle') {
          // A long message, a byte at a time: never idle, never finished.
          socket.write(Buffer.concat([Buffer.from('R'), int32(1000)]));
          timers.add(setInterval(() => socket.write('x'), 50));
        } else socket.write(auth(10, 'SCRAM-SHA-256\0\0'));
      } else if (step === 1) {
        step = 2;
        first = data.toString().slice(data.indexOf('n,,') + 3);
        const theirs = first.split('r=')[1]!;
        const nonce = sign === 'foreign-nonce' ? `not-yours-${theirs}` : sign === 'same-nonce' ? theirs : `${theirs}server`;
        challenge = `r=${nonce},s=${salt.toString('base64')},i=${iterations}`;
        socket.write(auth(11, challenge));
      } else if (step === 2) {
        step = 3;
        const [unproved, proof] = data.toString().slice(5).split(',p=') as [string, string];
        const signed = `${first},${challenge},${unproved}`;
        const clientKey = hmac(salted, 'Client Key');
        const signature = hmac(createHash('sha256').update(clientKey).digest(), signed);
        const expected = Buffer.from(clientKey.map((byte, i) => byte ^ signature[i]!)).toString('base64');
        if (sign !== 'forged' && proof !== expected) return void socket.end(frame('E', Buffer.from('SFATAL\0C28P01\0\0')));
        const verifier = sign === 'forged' ? Buffer.alloc(32) : hmac(hmac(salted, 'Server Key'), signed);
        socket.write(Buffer.concat([auth(12, `v=${verifier.toString('base64')}`), auth(0), frame('Z', Buffer.from('I'))]));
      } else if (data[0] === 'Q'.charCodeAt(0)) {
        const sql = data.toString().slice(5, -1);
        queries.push(sql);
        const answer: Buffer[] = [];
        if (sql.startsWith('SELECT') && databases.includes('redcolumn')) {
          answer.push(frame('D', Buffer.from([0, 1]), int32(1), Buffer.from('1')));
        }
        if (sql.startsWith('CREATE')) databases.push('redcolumn');
        socket.write(Buffer.concat([...answer, frame('Z', Buffer.from('I'))]));
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const close = () =>
    new Promise((resolve) => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    });
  return { received, queries, databases, close };
}
