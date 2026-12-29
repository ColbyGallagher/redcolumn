import { msg } from '@nb/i18n';
import { isAbort } from '../jobs/jobQueue';
import { BATCH_KINDS, batchLabel, type BatchCommand, type BatchKind, type BatchResult, type Corner } from './commands';

/**
 * Bulk sequences: Bulk menu commands chained into steps (OCR, then page labels, then auto-link,
 * then a stamp, …), saved with the profile and run on many files. Steps run in order, each on every
 * file still going: a file a step fails on is left out of the steps after it.
 */
export interface Sequence {
  id: string;
  name: string;
  steps: BatchCommand[];
  /** Files that change keep their contents before each step as a revision. */
  keepRevisions: boolean;
}

/** The format of an exported sequences file. */
export const SEQUENCE_FILE_FORMAT = 'redcolumn-bulk-sequences';

// --- Reading sequences from a file or the profile ---------------------------------------------

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, min: number, max: number, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback);
const oneOf = <T extends string | number>(v: unknown, options: readonly T[], fallback: T): T => (options.includes(v as T) ? (v as T) : fallback);
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const HEX = /^#[0-9a-f]{6}$/i;
/** The page sizes Page Setup may ask for, in points (14400 pt is 200 in). */
const PAGE_MIN = 1;
const PAGE_MAX = 14400;
const CORNERS: readonly Corner[] = ['topLeft', 'topRight', 'bottomLeft', 'bottomRight'];
const SLOTS = ['headerLeft', 'headerCenter', 'headerRight', 'footerLeft', 'footerCenter', 'footerRight'] as const;

/**
 * A step read from untrusted JSON: options missing or out of range take the Bulk dialog's defaults;
 * null for a step that cannot be run (an unknown command, or one without what it needs, such as a
 * stamp with no stamp). A Sign & Seal step never keeps a password.
 */
export function readStep(raw: unknown): BatchCommand | null {
  if (!isObject(raw) || !BATCH_KINDS.includes(raw.kind as BatchKind)) return null;
  const kind = raw.kind as BatchKind;
  switch (kind) {
    case 'flatten':
      return { kind, recovery: raw.recovery !== false };
    case 'reduce':
      return { kind, recompress: raw.recompress !== false, quality: num(raw.quality, 0.3, 0.95, 0.7) };
    case 'colour': {
      const m = raw.mode;
      if (m === 'grayscale' || m === 'black') return { kind, mode: m };
      if (isObject(m) && HEX.test(str(m.replace)) && HEX.test(str(m.with))) return { kind, mode: { replace: str(m.replace), with: str(m.with), tolerance: num(m.tolerance, 0, 1, 0) } };
      return { kind, mode: 'grayscale' };
    }
    case 'ocr':
      return { kind, dpi: oneOf(raw.dpi, [150, 200, 300], 200) };
    case 'summary':
      return { kind, format: oneOf(raw.format, ['csv', 'xml', 'pdf'] as const, 'csv') };
    case 'print':
      return { kind, content: oneOf(raw.content, ['all', 'document', 'markups'] as const, 'all') };
    case 'stamp': {
      const stampId = str(raw.stampId);
      if (!stampId) return null;
      return { kind, stampId, position: oneOf(raw.position, [...CORNERS, 'center'] as const, 'topRight'), pages: oneOf(raw.pages, ['all', 'first', 'last'] as const, 'first'), width: num(raw.width, 36, 1000, 180) };
    }
    case 'headerFooter': {
      const s = raw.spec;
      if (!isObject(s) || !isObject(s.text)) return null;
      const text: Partial<Record<(typeof SLOTS)[number], string>> = {};
      for (const slot of SLOTS) if (typeof s.text[slot] === 'string') text[slot] = s.text[slot] as string;
      const m = isObject(s.margin) ? s.margin : {};
      const b = isObject(s.bates) ? s.bates : {};
      return {
        kind,
        spec: {
          text,
          fontSize: num(s.fontSize, 4, 72, 10),
          color: HEX.test(str(s.color)) ? str(s.color) : '#000000',
          font: oneOf(s.font, ['Helvetica', 'Times', 'Courier'] as const, 'Helvetica'),
          margin: { top: num(m.top, 0, 500, 36), bottom: num(m.bottom, 0, 500, 36), left: num(m.left, 0, 500, 36), right: num(m.right, 0, 500, 36) },
          bates: { start: Math.round(num(b.start, 0, 1e9, 1)), digits: Math.round(num(b.digits, 1, 12, 6)), prefix: str(b.prefix), suffix: str(b.suffix) },
          startPage: Math.round(num(s.startPage, 0, 1e6, 1)),
        },
      };
    }
    case 'crop': {
      const m = isObject(raw.margins) ? raw.margins : {};
      return { kind, margins: { top: num(m.top, 0, 1e4, 36), right: num(m.right, 0, 1e4, 36), bottom: num(m.bottom, 0, 1e4, 36), left: num(m.left, 0, 1e4, 36) } };
    }
    case 'pageSetup': {
      const size = isObject(raw.size) ? raw.size : {};
      const { width, height } = size;
      if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height)) return null;
      if (width < PAGE_MIN || width > PAGE_MAX || height < PAGE_MIN || height > PAGE_MAX) return null;
      return { kind, size: { width, height }, fit: raw.fit !== false };
    }
    case 'split': {
      const naming = isObject(raw.naming) ? raw.naming : {};
      return { kind, by: oneOf(raw.by, ['count', 'size', 'bookmarks'] as const, 'count'), count: Math.round(num(raw.count, 1, 1e5, 1)), maxMb: num(raw.maxMb, 0.1, 1e4, 10), naming: { mode: oneOf(naming.mode, ['prefix', 'suffix', 'bookmarks'] as const, 'suffix'), pattern: str(naming.pattern, 'Part-#') } };
    }
    case 'sign': {
      const s = raw.sign;
      if (!isObject(s) || !str(s.idId)) return null;
      const timestampUrl = str(s.timestampUrl);
      return {
        kind,
        sign: {
          idId: str(s.idId),
          password: '',
          reason: str(s.reason),
          location: str(s.location),
          certify: oneOf(s.certify, [0, 1, 2, 3] as const, 0),
          imageId: str(s.imageId) || null,
          placement: oneOf(s.placement, ['invisible', ...CORNERS] as const, 'bottomRight'),
          page: oneOf(s.page, ['first', 'last'] as const, 'first'),
          timestampUrl: /^https?:\/\//i.test(timestampUrl) ? timestampUrl : null,
          ltv: s.ltv === true && /^https?:\/\//i.test(timestampUrl),
        },
      };
    }
    case 'script': {
      const source = str(raw.source);
      if (!source.trim()) return null;
      return { kind, name: str(raw.name), source };
    }
    default:
      return { kind } as BatchCommand;
  }
}

/** A sequence read from untrusted JSON, with the steps that cannot be run counted in `dropped`; null if it is not a sequence. */
export function readSequence(raw: unknown, newId: () => string): { sequence: Sequence; dropped: number } | null {
  if (!isObject(raw) || !Array.isArray(raw.steps)) return null;
  const steps = raw.steps.map(readStep);
  const kept = steps.filter((s): s is BatchCommand => s !== null);
  return {
    sequence: { id: str(raw.id) || newId(), name: str(raw.name).trim() || msg('Sequence'), steps: kept, keepRevisions: raw.keepRevisions !== false },
    dropped: steps.length - kept.length,
  };
}

/** The sequences of the profile, as stored (anything unreadable left out). */
export function readSavedSequences(raw: unknown, newId: () => string): Sequence[] {
  return Array.isArray(raw) ? raw.flatMap((r) => readSequence(r, newId)?.sequence ?? []) : [];
}

/** A sequence as it is saved or exported: no passwords. */
export function forSaving(sequence: Sequence): Sequence {
  return { ...sequence, steps: sequence.steps.map((s) => (s.kind === 'sign' ? { ...s, sign: { ...s.sign, password: '' } } : s)) };
}

/** Sequences as an exported file. */
export function sequencesFile(sequences: readonly Sequence[]): string {
  return JSON.stringify({ format: SEQUENCE_FILE_FORMAT, version: 1, sequences: sequences.map(forSaving) }, null, 2) + '\n';
}

/** An exported sequences file (or a single sequence) read back, given new ids; throws if it is not one. */
export function readSequencesFile(text: string, newId: () => string): { sequences: Sequence[]; dropped: number } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(msg('This is not a sequences file.'));
  }
  const list = isObject(raw) && raw.format === SEQUENCE_FILE_FORMAT && Array.isArray(raw.sequences) ? raw.sequences : isObject(raw) && Array.isArray(raw.steps) ? [raw] : null;
  if (!list) throw new Error(msg('This is not a sequences file.'));
  const read = list.map((r) => readSequence(r, newId));
  const sequences = read.flatMap((r) => (r ? [{ ...r.sequence, id: newId() }] : []));
  if (!sequences.length) throw new Error(msg('This is not a sequences file.'));
  return { sequences, dropped: read.reduce((n, r) => n + (r?.dropped ?? 0), 0) };
}

/** A URL's host, for showing where a step's time stamps come from. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** What a step will do, in a few words: `OCR · 300 dpi`. */
export function describeStep(step: BatchCommand, names: { stamp?: (id: string) => string | undefined } = {}): string {
  const label = batchLabel(step.kind);
  const detail = ((): string | null => {
    switch (step.kind) {
      case 'ocr':
        return msg('{dpi} dpi', { dpi: step.dpi });
      case 'flatten':
        return step.recovery ? msg('recoverable') : null;
      case 'colour':
        return step.mode === 'grayscale' ? msg('Greyscale') : step.mode === 'black' ? msg('Black') : null;
      case 'summary':
        return step.format.toUpperCase();
      case 'stamp':
        return names.stamp?.(step.stampId) ?? null;
      case 'script':
        return step.name || null;
      case 'sign':
        // An imported step can name any server: show which before it is run.
        return step.sign.timestampUrl ? msg('time stamp from {host}', { host: hostOf(step.sign.timestampUrl) }) : null;
      default:
        return null;
    }
  })();
  return detail ? `${label} · ${detail}` : label;
}

// --- Running a sequence ---------------------------------------------------------------------

/** One file's results, step by step. */
export interface SequenceFileLog {
  fileId: string;
  name: string;
  steps: { step: number; ok: boolean; message: string }[];
  /** `done` after every step; `failed` at a step, the rest skipped; `stopped` by Cancel before the end. */
  outcome: 'done' | 'failed' | 'stopped';
}

export interface SequenceLog {
  files: SequenceFileLog[];
  /** Cancelled part-way: steps already done on a file keep their changes. */
  cancelled: boolean;
}

export interface SequenceRunContext {
  signal: AbortSignal;
  progress: (done: number, total: number, status?: string) => void;
}

/** Runs one step on some files, reporting each file's result. */
export type StepRunner = (step: BatchCommand, fileIds: string[], onResult: (r: BatchResult) => void, ctx: SequenceRunContext) => Promise<void>;

/**
 * Steps that make their output (a report, a ZIP, a print job) after the last file: a file they
 * reported as done is not done until the step has ended.
 */
const OUTPUT_KINDS: ReadonlySet<BatchKind> = new Set(['summary', 'print', 'split', 'download']);

/**
 * Runs `steps` in order on `files`, each step on every file that has not failed yet. Progress is the
 * steps' together (step k's part out of k of n). A step that fails as a whole (a stamp no longer
 * in the library, say) fails every file it had not reported; one that makes its output at the end
 * fails the files it had reported as done too, as they got no output. Cancel stops between files: the log says how
 * far each file got, and `onLog` hears it after each result.
 */
export async function runSequence(steps: readonly BatchCommand[], files: readonly { id: string; name: string }[], runStep: StepRunner, ctx: SequenceRunContext, onLog?: (log: SequenceLog) => void): Promise<SequenceLog> {
  const logs = new Map(files.map((f) => [f.id, { fileId: f.id, name: f.name, steps: [], outcome: 'done' } as SequenceFileLog]));
  const log = (): SequenceLog => ({ files: [...logs.values()].map((l) => ({ ...l, steps: [...l.steps] })), cancelled: aborted || ctx.signal.aborted });
  const failed = new Set<string>();
  const n = steps.length;
  // Set when a step ends the run by an abort, whether or not the outer signal says so.
  let aborted = false;
  for (let k = 0; k < n; k++) {
    const step = steps[k]!;
    const going = files.filter((f) => !failed.has(f.id)).map((f) => f.id);
    if (!going.length) break;
    if (ctx.signal.aborted) break;
    const stepName = batchLabel(step.kind);
    const reported = new Set<string>();
    const record = (r: BatchResult) => {
      const l = logs.get(r.fileId);
      if (!l) return;
      reported.add(r.fileId);
      l.steps.push({ step: k, ok: r.ok, message: r.message });
      if (!r.ok) {
        failed.add(r.fileId);
        l.outcome = 'failed';
      }
      onLog?.(log());
    };
    const stepCtx: SequenceRunContext = {
      signal: ctx.signal,
      progress: (done, total, status) => {
        const part = total > 0 ? Math.min(1, done / total) : 0;
        ctx.progress(k * 1000 + Math.round(part * 1000), n * 1000, msg('Step {number} of {count}: {step}{value}', { number: k + 1, count: n, step: stepName, value: status ? ` · ${status}` : '' }));
      },
    };
    stepCtx.progress(0, 1);
    try {
      await runStep(step, going, record, stepCtx);
    } catch (err) {
      if (isAbort(err) || ctx.signal.aborted) {
        aborted = true;
        // Stopped before the output was made: the step was not done on any file.
        if (OUTPUT_KINDS.has(step.kind)) for (const l of logs.values()) l.steps = l.steps.filter((s) => s.step !== k || !s.ok);
        break;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (OUTPUT_KINDS.has(step.kind)) {
        for (const l of logs.values()) {
          const done = l.steps.find((s) => s.step === k && s.ok);
          if (!done) continue;
          l.steps[l.steps.indexOf(done)] = { step: k, ok: false, message };
          l.outcome = 'failed';
          failed.add(l.fileId);
        }
        onLog?.(log());
      }
      for (const id of going) if (!reported.has(id)) record({ fileId: id, name: logs.get(id)!.name, ok: false, message });
    }
  }
  if (aborted || ctx.signal.aborted) for (const l of logs.values()) if (l.outcome === 'done' && l.steps.length < n) l.outcome = 'stopped';
  const out = log();
  onLog?.(out);
  return out;
}
