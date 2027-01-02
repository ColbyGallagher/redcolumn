import type { PrintJobSettings, RedcolumnDesktop } from './host';

/** Draws the pages and prints the drawings (desktop/printImages.ts). */
export type PrintImages = (bytes: Uint8Array, host: RedcolumnDesktop, job: PrintJobSettings) => Promise<void>;

/**
 * Prints straight to the chosen printer, as vector graphics where that prints everything, and
 * otherwise as drawn pages: when the direct print fails, or on Windows when it would lose turned
 * hairlines.
 */
export async function sendToPrinter(host: RedcolumnDesktop, bytes: Uint8Array, job: PrintJobSettings, printImages: PrintImages): Promise<void> {
  if (host.platform === 'win32') {
    // Loaded on use: it needs pdf-lib.
    const { hasTiltedHairlines } = await import('../documents/tiltedHairlines.ts');
    // A file the check cannot read still prints the usual way.
    if (await hasTiltedHairlines(bytes).catch(() => false)) return printImages(bytes, host, job);
  }
  try {
    await host.printPdf(bytes, job);
  } catch {
    await printImages(bytes, host, job);
  }
}
