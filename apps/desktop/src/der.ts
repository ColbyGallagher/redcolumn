/**
 * Writing the DER an ECDSA signature needs. This only builds bytes: it never reads DER, so there is
 * nothing to recurse into. What it is given comes from a driver or a system program, so its size is
 * checked first.
 */

/** The longest r‖s accepted: two 66-byte halves, a P-521 signature. Nothing larger is an ECDSA signature here. */
export const MAX_ECDSA_RAW = 132;

/** A DER INTEGER for an unsigned big-endian value. */
function derInt(b: Buffer): Buffer {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b[i]! & 0x80 ? Buffer.concat([Buffer.from([0]), b.subarray(i)]) : b.subarray(i);
  return Buffer.concat([Buffer.from([0x02]), derLength(v.length), v]);
}
// Lengths come from MAX_ECDSA_RAW, so one length byte (or the 0x81 form) is always enough.
function derLength(n: number): Buffer {
  return n < 0x80 ? Buffer.from([n]) : Buffer.from([0x81, n]);
}
/**
 * An ECDSA signature as r‖s (PKCS#11, Windows CNG) as the DER SEQUENCE a CMS carries. Throws for
 * anything that cannot be two equal halves of 1 to 66 bytes each.
 */
export function ecdsaToDer(raw: Buffer): Buffer {
  if (raw.length < 2 || raw.length > MAX_ECDSA_RAW || raw.length % 2) throw new Error('That is not an ECDSA signature.');
  const half = raw.length / 2;
  const body = Buffer.concat([derInt(raw.subarray(0, half)), derInt(raw.subarray(half))]);
  return Buffer.concat([Buffer.from([0x30]), derLength(body.length), body]);
}
