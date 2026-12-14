import { msg } from '@nb/i18n';
import type { ColourMode } from '../documents/process';
import type { HeaderFooterSpec } from '../documents/headerFooter';
import type { SplitSpec } from '../documents/pageTools';

/** The Bulk menu's commands, each run on many library files, and the steps of a sequence. */

export type Corner = 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';

/** Batch Sign & Seal: one Digital ID signs every file, with an optional seal picture. */
export interface BatchSign {
  idId: string;
  password: string;
  reason: string;
  location: string;
  certify: 0 | 1 | 2 | 3;
  /** A saved signature or seal picture shown in the signature, or none. */
  imageId: string | null;
  placement: 'invisible' | Corner;
  page: 'first' | 'last';
  timestampUrl: string | null;
  /** Add long-term validation data once signed. */
  ltv: boolean;
}

export type BatchCommand =
  | { kind: 'flatten'; recovery: boolean }
  | { kind: 'unflatten' }
  | { kind: 'reduce'; recompress: boolean; quality: number }
  | { kind: 'repair' }
  | { kind: 'colour'; mode: ColourMode }
  | { kind: 'ocr'; dpi: number }
  | { kind: 'removeHeaderFooter' }
  | { kind: 'summary'; format: 'csv' | 'xml' | 'pdf' }
  | { kind: 'print'; content: 'all' | 'document' | 'markups' }
  | { kind: 'link' }
  | { kind: 'stamp'; stampId: string; position: Corner | 'center'; pages: 'all' | 'first' | 'last'; width: number }
  | { kind: 'headerFooter'; spec: HeaderFooterSpec }
  | { kind: 'crop'; margins: { top: number; right: number; bottom: number; left: number } }
  | { kind: 'pageSetup'; size: { width: number; height: number }; fit: boolean }
  | ({ kind: 'split' } & SplitSpec)
  | { kind: 'sign'; sign: BatchSign }
  | { kind: 'pageLabels' }
  /** A markup script (Tools › Scripts), its text kept with the step so a sequence carries it. */
  | { kind: 'script'; name: string; source: string }
  /** Each file with its markups, downloaded (several in one ZIP). */
  | { kind: 'download' };

export type BatchKind = BatchCommand['kind'];

export interface BatchSpec {
  command: BatchCommand;
  fileIds: string[];
  /** Files that change keep their contents before as a revision. */
  keepRevisions: boolean;
}

export interface BatchResult {
  fileId: string;
  name: string;
  ok: boolean;
  message: string;
}

/** The bulk operations in English, in menu order: revision notes are stored in English. */
export const BATCH_ENGLISH: Record<BatchKind, string> = {
  flatten: 'Flatten',
  unflatten: 'Unflatten',
  reduce: 'Reduce File Size',
  repair: 'Repair',
  colour: 'Colour Processing',
  ocr: 'OCR',
  removeHeaderFooter: 'Remove Headers & Footers',
  summary: 'Markup Summary',
  print: 'Print',
  link: 'Auto-Link Sheets',
  stamp: 'Apply Stamp',
  headerFooter: 'Headers & Footers',
  crop: 'Crop Pages',
  pageSetup: 'Page Setup',
  split: 'Split',
  sign: 'Sign & Seal',
  pageLabels: 'Page Labels (AutoMark)',
  script: 'Run Script',
  download: 'Download Copies',
};

/** The bulk operations, in menu order. */
export const BATCH_KINDS = Object.keys(BATCH_ENGLISH) as BatchKind[];

/** Commands that write the files (and so can keep revisions). */
export const WRITES: ReadonlySet<BatchKind> = new Set(['flatten', 'unflatten', 'reduce', 'repair', 'colour', 'ocr', 'removeHeaderFooter', 'headerFooter', 'crop', 'pageSetup', 'sign', 'pageLabels']);

/** A bulk operation's name. */
export function batchLabel(kind: BatchKind): string {
  const labels: Record<BatchKind, string> = {
    flatten: msg('Flatten'),
    unflatten: msg('Unflatten'),
    reduce: msg('Reduce File Size'),
    repair: msg('Repair'),
    colour: msg('Colour Processing'),
    ocr: msg('OCR'),
    removeHeaderFooter: msg('Remove Headers & Footers'),
    summary: msg('Markup Summary'),
    print: msg('Print'),
    link: msg('Auto-Link Sheets'),
    stamp: msg('Apply Stamp'),
    headerFooter: msg('Headers & Footers'),
    crop: msg('Crop Pages'),
    pageSetup: msg('Page Setup'),
    split: msg('Split'),
    sign: msg('Sign & Seal'),
    pageLabels: msg('Page Labels (AutoMark)'),
    script: msg('Run Script'),
    download: msg('Download Copies'),
  };
  return labels[kind];
}
