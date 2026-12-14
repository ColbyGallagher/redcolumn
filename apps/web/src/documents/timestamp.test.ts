import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readTimestamp, timestampRequest, timestampToken } from './pki.ts';

/**
 * RFC 3161 against a real time stamp server's recorded exchange (test/fixtures/tsa): OpenSSL
 * made the request (`openssl ts -query -sha256 -cert`) over the bytes below, and DigiCert's public
 * server answered it. The expected time and nonce are the ones `openssl ts -reply -text` reads
 * from that answer.
 */
const fixtures = new URL('../../test/fixtures/tsa/', import.meta.url);
const recordedRequest = new Uint8Array(readFileSync(new URL('digicert-request.tsq', fixtures)));
const recordedResponse = new Uint8Array(readFileSync(new URL('digicert-response.tsr', fixtures)));
/** What was time stamped: in a signature, the CMS signature value. */
const signatureValue = new TextEncoder().encode('redcolumn sample signature value');
const nonce = Uint8Array.from(Buffer.from('b3bddb78d50a2642', 'hex'));

test('timestampRequest encodes the same TimeStampReq as OpenSSL', () => {
  const hash = new Uint8Array(createHash('sha256').update(signatureValue).digest());
  // version 1, messageImprint { sha256 with NULL parameters, the hash }, nonce (a leading 00 keeps
  // it positive, its top bit being set), certReq TRUE: RFC 3161, 2.4.1.
  const expected = Buffer.concat([
    Buffer.from('3044020101', 'hex'),
    Buffer.from('3031300d060960864801650304020105000420', 'hex'),
    Buffer.from(hash),
    Buffer.from('020900', 'hex'),
    Buffer.from(nonce),
    Buffer.from('0101ff', 'hex'),
  ]);
  assert.deepEqual(Buffer.from(timestampRequest(hash, nonce)), expected);
  assert.deepEqual(Buffer.from(timestampRequest(hash, nonce)), Buffer.from(recordedRequest));
});

test('a recorded DigiCert answer gives a token that checks out against the stamped signature', async () => {
  const token = timestampToken(recordedResponse);
  // The token is the response's second element, a ContentInfo (SEQUENCE) for signedData.
  assert.equal(token[0], 0x30);
  const info = await readTimestamp(token, signatureValue);
  assert.equal(info.problem, null);
  assert.equal(info.verified, true);
  assert.equal(info.time.toISOString(), '2026-12-14T04:19:27.000Z');
  assert.match(info.tsa, /DigiCert/);
  // The TSA's certificate first, then the rest of the chain it sends.
  assert.ok(info.certificates.length >= 2);
});

test('the recorded answer does not vouch for another signature', async () => {
  const info = await readTimestamp(timestampToken(recordedResponse), new TextEncoder().encode('another signature value'));
  assert.equal(info.verified, false);
  assert.match(info.problem!, /another signature/);
});

test('a TimeStampResp with status rejection is refused with the server’s words', () => {
  // PKIStatusInfo { status 2 (rejection), statusString { "bad request" } }, no token: RFC 3161, 2.4.2.
  const words = Buffer.from('bad request');
  const statusString = Buffer.concat([Buffer.from([0x30, words.length + 2, 0x0c, words.length]), words]);
  const statusInfo = Buffer.concat([Buffer.from([0x30, 3 + statusString.length, 0x02, 0x01, 0x02]), statusString]);
  const response = Buffer.concat([Buffer.from([0x30, statusInfo.length]), statusInfo]);
  assert.throws(() => timestampToken(new Uint8Array(response)), /refused: bad request/);
});
