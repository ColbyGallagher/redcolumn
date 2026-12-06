/** A TIFF scan, by type or name: opened as a PDF by its own converter (tiffOpen.ts), never drawn on a canvas. */
export const isTiffFile = (file: { name: string; type: string }) => file.type === 'image/tiff' || /\.tiff?$/i.test(file.name);
