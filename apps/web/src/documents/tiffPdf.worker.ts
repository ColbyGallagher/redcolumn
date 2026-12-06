/// <reference lib="webworker" />
import { tiffToPdf } from './tiffPdf.ts';
import { TiffFormatError, TiffUnsupportedError, type TiffUnsupportedReason } from './tiffErrors.ts';

/** Converts one TIFF to a PDF off the main thread. */

export interface TiffConvertRequest {
  bytes: Uint8Array;
}

export type TiffConvertResponse =
  | { ok: true; pdf: Uint8Array }
  | { ok: false; kind: 'unsupported'; reason: TiffUnsupportedReason; message: string }
  | { ok: false; kind: 'format' | 'other'; message: string };

self.onmessage = async (e: MessageEvent<TiffConvertRequest>) => {
  // Only the page that started this worker can post to it; ignore anything else.
  if (e.origin && e.origin !== self.location.origin) return;
  if (!e.data || !(e.data.bytes instanceof Uint8Array)) return;
  let reply: TiffConvertResponse;
  try {
    reply = { ok: true, pdf: await tiffToPdf(e.data.bytes) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reply = err instanceof TiffUnsupportedError ? { ok: false, kind: 'unsupported', reason: err.reason, message } : { ok: false, kind: err instanceof TiffFormatError ? 'format' : 'other', message };
  }
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(reply, reply.ok ? [reply.pdf.buffer] : []);
};
