/** Far longer than any answer to a sign-in or a refresh. */
const MAX_ANSWER_BYTES = 64 * 1024;

/**
 * The JSON object a server answered with, read no further than `max` bytes. Null for anything
 * else: a longer answer, one cut off, or one that is not an object. `tooLong` is told of a longer
 * one, for a caller that counts it as no answer at all.
 */
export async function readAnswer(res: Response, max = MAX_ANSWER_BYTES, tooLong?: () => void): Promise<Record<string, unknown> | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > max) {
        void reader.cancel().catch(() => undefined);
        tooLong?.();
        return null;
      }
      chunks.push(value);
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
