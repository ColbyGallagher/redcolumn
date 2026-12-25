/**
 * Reading an answer from another computer. A time limit does not stop it from being enormous, so no
 * more than a stated number of bytes is ever taken in.
 */

/** Far more than a /config.json, an invite or a sign-in answer needs. */
export const ANSWER_BYTES = 256 * 1024;

export class AnswerTooLong extends Error {}

/** The answer as JSON. Throws when it is longer than `max` bytes, dropping the connection, or is not JSON. */
export async function readJson(res: Response, max = ANSWER_BYTES): Promise<unknown> {
  const reader = res.body?.getReader();
  const pieces: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const piece = await reader?.read();
    if (!piece || piece.done) break;
    length += piece.value.byteLength;
    if (length > max) {
      void reader!.cancel().catch(() => undefined);
      throw new AnswerTooLong('The answer is too long.');
    }
    pieces.push(piece.value);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(pieces))) as unknown;
}
