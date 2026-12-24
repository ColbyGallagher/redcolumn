// HTTPS requests that trust a test's own certificate, which fetch cannot be told to.
import assert from 'node:assert/strict';
import { request } from 'node:https';

export interface Response {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** One request on a new connection, trusting `ca` and nothing else. */
export function httpsFetch(
  url: string,
  ca: string,
  options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const sent = request(url, { ca, agent: false, method: options.method, headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    sent.on('error', reject);
    sent.setTimeout(20_000, () => sent.destroy(new Error(`no answer from ${url}`)));
    sent.end(options.body);
  });
}

/** Signs in and returns the session cookie. */
export async function signIn(base: string, ca: string, email: string, password: string): Promise<string> {
  const login = await httpsFetch(`${base}/auth/login`, ca, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, login.text);
  return (login.headers['set-cookie'] as string[])[0]!.split(';')[0]!;
}
