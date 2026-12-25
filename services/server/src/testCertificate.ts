// A self-signed certificate for 127.0.0.1, made as a test runs, so that no private key is committed.
// Node can sign but cannot build certificates, so the few DER structures are written out here.
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const head = n < 0x80 ? [tag, n] : n < 0x100 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from(head), body]);
}

const sequence = (...parts: Buffer[]) => der(0x30, ...parts);
const hex = (value: string) => Buffer.from(value, 'hex');

export function testCertificate(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = sequence(der(0x06, hex('2a8648ce3d040302'))); // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(der(0x06, hex('550403')), der(0x0c, Buffer.from('redcolumn test')))));
  const time = (offsetDays: number) => {
    const date = new Date(Date.now() + offsetDays * 86_400_000).toISOString();
    return der(0x18, Buffer.from(`${date.slice(0, 19).replace(/[-:T]/g, '')}Z`));
  };
  // subjectAltName: IP 127.0.0.1
  const altName = sequence(der(0x06, hex('551d11')), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1]), randomBytes(8)),
    algorithm,
    name,
    sequence(time(-1), time(30)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(altName)),
  );
  const certificate = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: new X509Certificate(certificate).toString(),
  };
}
