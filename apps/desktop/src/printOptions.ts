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

/** Standard paper sizes (upright, points) mapped to CUPS and Windows Print Schema names. */
const STANDARD_MEDIA: readonly { w: number; h: number; cups: string; psk: string }[] = [
  { w: 2384, h: 3370, cups: 'A0', psk: 'psk:ISOA0' },
  { w: 1684, h: 2384, cups: 'A1', psk: 'psk:ISOA1' },
  { w: 1191, h: 1684, cups: 'A2', psk: 'psk:ISOA2' },
  { w: 842, h: 1191, cups: 'A3', psk: 'psk:ISOA3' },
  { w: 595, h: 842, cups: 'A4', psk: 'psk:ISOA4' },
  { w: 420, h: 595, cups: 'A5', psk: 'psk:ISOA5' },
  { w: 612, h: 792, cups: 'Letter', psk: 'psk:NorthAmericaLetter' },
  { w: 612, h: 1008, cups: 'Legal', psk: 'psk:NorthAmericaLegal' },
  { w: 792, h: 1224, cups: 'Tabloid', psk: 'psk:NorthAmericaTabloid' },
];

function matchMedia(width: number, height: number) {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  return STANDARD_MEDIA.find((m) => Math.abs(m.w - short) <= 2 && Math.abs(m.h - long) <= 2) ?? null;
}

/** Arguments for CUPS `lp` (macOS and Linux) to print a vector PDF directly. */
export function lpArgs(s: JobSettings, file: string): string[] {
  const short = Math.round(Math.min(s.width, s.height));
  const long = Math.round(Math.max(s.width, s.height));
  const media = matchMedia(s.width, s.height)?.cups ?? `Custom.${short}x${long}pt`;
  const args = ['-d', s.deviceName, '-n', String(s.copies), '-o', 'collate=true', '-o', `media=${media}`];
  if (s.greyscale) args.push('-o', 'ColorModel=Gray', '-o', 'print-color-mode=monochrome');
  args.push('--', file);
  return args;
}

/** Windows PrintTicket XML for direct vector PDF printing via Direct2D PrintControl. */
export function printTicketXml(s: JobSettings): string {
  const widthMicrons = Math.round(Math.min(s.width, s.height) * MICRONS_PER_POINT);
  const heightMicrons = Math.round(Math.max(s.width, s.height) * MICRONS_PER_POINT);
  const orient = s.width > s.height ? 'psk:Landscape' : 'psk:Portrait';
  const color = s.greyscale ? 'psk:Monochrome' : 'psk:Color';
  const matched = matchMedia(s.width, s.height);
  const mediaOption = matched
    ? `<psf:Option name="${matched.psk}"/>`
    : `<psf:Option name="psk:CustomMediaSize"><psf:ScoredProperty name="psk:MediaSizeWidth"><psf:Value xsi:type="xsd:integer">${widthMicrons}</psf:Value></psf:ScoredProperty><psf:ScoredProperty name="psk:MediaSizeHeight"><psf:Value xsi:type="xsd:integer">${heightMicrons}</psf:Value></psf:ScoredProperty></psf:Option>`;
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<psf:PrintTicket version="1" xmlns:psf="http://schemas.microsoft.com/windows/2003/08/printing/printschemaframework" xmlns:psk="http://schemas.microsoft.com/windows/2003/08/printing/printschemakeywords" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">' +
    `<psf:ParameterInit name="psk:JobCopiesAllDocuments"><psf:Value xsi:type="xsd:integer">${s.copies}</psf:Value></psf:ParameterInit>` +
    '<psf:Feature name="psk:DocumentCollate"><psf:Option name="psk:Collated"/></psf:Feature>' +
    `<psf:Feature name="psk:PageOrientation"><psf:Option name="${orient}"/></psf:Feature>` +
    `<psf:Feature name="psk:PageOutputColor"><psf:Option name="${color}"/></psf:Feature>` +
    `<psf:Feature name="psk:PageMediaSize">${mediaOption}</psf:Feature>` +
    '</psf:PrintTicket>'
  );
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
