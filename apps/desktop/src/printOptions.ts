/**
 * What the Print window asks the printer for, checked before it reaches Electron or a program.
 * Kept apart from print.ts so it can be tested without Electron.
 */
export interface JobSettings {
  /** The printer, by the name the system gave. */
  deviceName: string;
  copies: number;
  /** The sheet's size in points, wider than tall for landscape. */
  width: number;
  height: number;
  greyscale: boolean;
}

const MAX_COPIES = 999;
/** Larger than any paper offered (A0 is 3370 pt long). */
const MAX_POINTS = 14_400;
const MICRONS_PER_POINT = 25_400 / 72;

/** The settings from the page, or an error: only a listed printer and sensible numbers pass. */
export function jobSettings(raw: unknown, printers: readonly string[]): JobSettings {
  const s = (raw ?? {}) as Partial<Record<keyof JobSettings, unknown>>;
  const size = (v: unknown): v is number => typeof v === 'number' && v > 0 && v <= MAX_POINTS;
  if (typeof s.deviceName !== 'string' || !printers.includes(s.deviceName)) throw new Error('That printer is not available.');
  if (typeof s.copies !== 'number' || !Number.isInteger(s.copies) || s.copies < 1 || s.copies > MAX_COPIES) throw new Error('The number of copies is not valid.');
  if (!size(s.width) || !size(s.height)) throw new Error('The paper size is not valid.');
  return { deviceName: s.deviceName, copies: s.copies, width: s.width, height: s.height, greyscale: s.greyscale === true };
}

/** Electron's options for printing without its dialog. Paper is given upright, in microns. */
export function printOptions(s: JobSettings) {
  return {
    silent: true,
    deviceName: s.deviceName,
    copies: s.copies,
    collate: true,
    color: !s.greyscale,
    landscape: s.width > s.height,
    pageSize: { width: Math.round(Math.min(s.width, s.height) * MICRONS_PER_POINT), height: Math.round(Math.max(s.width, s.height) * MICRONS_PER_POINT) },
    margins: { marginType: 'none' as const },
  };
}

/** The command that asks the system which printer is the default one. */
export function defaultPrinterCommand(platform: NodeJS.Platform): [string, string[]] {
  return platform === 'win32' ? ['reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device']] : ['lpstat', ['-d']];
}

export function parseDefaultPrinter(platform: NodeJS.Platform, output: string): string | null {
  // Windows: "Device    REG_SZ    <name>,winspool,<port>". CUPS: "system default destination: <name>".
  const found = platform === 'win32' ? /\bDevice\s+REG_SZ\s+([^,\r\n]+)/.exec(output) : /destination:\s*(\S+)/.exec(output);
  return found?.[1]?.trim() || null;
}
