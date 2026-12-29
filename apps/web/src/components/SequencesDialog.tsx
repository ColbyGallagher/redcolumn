import { msg, msgParts } from '@nb/i18n';
import { useMemo, useRef, useState } from 'react';
import { keyed } from '../i18n/keyed';
import type { StoredFile } from '../storage/fileStore';
import type { DrawingSet } from '../storage/sets';
import type { FileGroup } from '../storage/fileGroups';
import type { DigitalIdRecord } from '../documents/digitalIds';
import type { SavedSignature } from '../signatures/signatures';
import type { StampDef } from '@nb/markup';
import { updateWorkspace, useWorkspace, type SavedScript } from '../workspace/profiles';
import { BATCH_KINDS, batchLabel, WRITES, type BatchCommand, type BatchKind } from '../batch/commands';
import { describeStep, forSaving, readSavedSequences, readSequencesFile, sequencesFile, type Sequence, type SequenceLog } from '../batch/sequence';
import { BatchDialog, BatchFiles } from './BatchDialog';
import { canTimestamp } from './DigitalSignatures';
import { commandPolicy } from '../commands/commandPolicy';

const newId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `q${Date.now()}${Math.random()}`);

/** A sequence to start from: the Bluebeam-style issue set. */
const starter = (): Sequence => ({ id: newId(), name: msg('New sequence'), steps: [{ kind: 'ocr', dpi: 200 }, { kind: 'pageLabels' }, { kind: 'link' }], keepRevisions: true });

interface Props {
  files: readonly StoredFile[];
  sets: readonly DrawingSet[];
  groups: readonly FileGroup[];
  /** Files to start with (the document in front). */
  selected: readonly string[];
  stamps: readonly StampDef[];
  ids: readonly DigitalIdRecord[];
  pictures: readonly SavedSignature[];
  scripts: readonly SavedScript[];
  /** Runs the sequence as a job; `onLog` hears each result; the signal is the dialog's Cancel. Null if it never started. */
  onRun: (sequence: Sequence, fileIds: string[], onLog: (log: SequenceLog) => void, signal: AbortSignal) => Promise<SequenceLog | null>;
  /** Saves an exported sequences file. */
  onExport: (name: string, text: string) => void;
  onClose: () => void;
}

/**
 * Bulk › Sequences: Bulk commands chained into steps, saved with the profile, and run on the open
 * document or many files, with each file's result step by step.
 */
export function SequencesDialog({ files, sets, groups, selected, stamps, ids, pictures, scripts, onRun, onExport, onClose }: Props) {
  const ws = useWorkspace();
  const saved = useMemo(() => readSavedSequences(ws.sequences, newId), [ws.sequences]);
  const [editing, setEditing] = useState<Sequence>(() => saved[0] ?? starter());
  const [stepFor, setStepFor] = useState<{ index: number | null; kind: BatchKind } | null>(null);
  const [chosen, setChosen] = useState<string[]>(() => selected.filter((id) => files.some((f) => f.id === id)));
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [log, setLog] = useState<SequenceLog | null>(null);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const cancel = useRef<AbortController | null>(null);
  const importInput = useRef<HTMLInputElement>(null);

  const isSaved = saved.some((s) => s.id === editing.id);
  const dirty = !isSaved || JSON.stringify(forSaving(saved.find((s) => s.id === editing.id)!)) !== JSON.stringify(forSaving(editing));
  const ordered = files.filter((f) => chosen.includes(f.id)).map((f) => f.id);
  const stampName = (id: string) => stamps.find((s) => s.id === id)?.name;
  // Digital IDs the Sign & Seal steps use that need a password typed (a card with a PIN pad asks itself).
  const signIds = [...new Set(editing.steps.flatMap((s) => (s.kind === 'sign' ? [s.sign.idId] : [])))].map((id) => ({ id, record: ids.find((r) => r.id === id) }));
  const needPassword = signIds.filter((x) => x.record && !x.record.token?.pinPad);
  const missingId = signIds.some((x) => !x.record);
  const refused = editing.steps.map((s) => commandPolicy(`batch.${s.kind}`).disabledReason).find(Boolean);
  // What a step needs and this device does not have (an imported sequence, or one saved before it was removed).
  const problem = missingId
    ? msg('A Sign & Seal step uses a Digital ID that is no longer on this device: change the step.')
    : editing.steps.some((s) => s.kind === 'stamp' && !stamps.some((x) => x.id === s.stampId))
      ? msg('A stamp step uses a stamp that is not in your library: change the step.')
      : editing.steps.some((s) => s.kind === 'sign' && s.sign.imageId && !pictures.some((p) => p.id === s.sign.imageId))
        ? msg('A Sign & Seal step uses a seal picture that is not on this device: change the step.')
        : !canTimestamp() && editing.steps.some((s) => s.kind === 'sign' && s.sign.timestampUrl)
          ? msg('A Sign & Seal step asks for a time stamp, which needs the desktop app: change the step.')
          : refused;
  // What is left to do before Run.
  const hint = !ordered.length
    ? msg('Tick the files to run on.')
    : ordered.length < 2 && editing.steps.some((s) => s.kind === 'link')
      ? msg('Auto-Link Sheets needs at least two files.')
      : needPassword.some((x) => !passwords[x.id])
        ? msg('Type each password or PIN to run.')
        : null;
  const canRun = editing.steps.length > 0 && !problem && !hint;

  const writeAll = (list: Sequence[]) => updateWorkspace((w) => ({ ...w, sequences: list.map(forSaving).sort((a, b) => a.name.localeCompare(b.name)) }));
  const save = () => writeAll([...saved.filter((s) => s.id !== editing.id), editing]);
  const remove = () => {
    writeAll(saved.filter((s) => s.id !== editing.id));
    setEditing(saved.find((s) => s.id !== editing.id) ?? starter());
  };
  const setSteps = (steps: BatchCommand[]) => setEditing({ ...editing, steps });
  const move = (i: number, by: number) => {
    const steps = [...editing.steps];
    const [step] = steps.splice(i, 1);
    steps.splice(i + by, 0, step!);
    setSteps(steps);
  };

  const run = async () => {
    if (!canRun || running) return;
    // Passwords are put in for this run only.
    const withPasswords: Sequence = { ...editing, steps: editing.steps.map((s) => (s.kind === 'sign' && passwords[s.sign.idId] ? { ...s, sign: { ...s.sign, password: passwords[s.sign.idId]! } } : s)) };
    cancel.current = new AbortController();
    setRunning(true);
    setLog(null);
    try {
      const done = await onRun(withPasswords, ordered, setLog, cancel.current.signal);
      if (done) setLog(done);
    } finally {
      // Typed for one run only.
      setPasswords({});
      setRunning(false);
      cancel.current = null;
    }
  };

  if (stepFor)
    return (
      <BatchDialog
        initial={stepFor.kind}
        files={files}
        sets={sets}
        groups={groups}
        selected={[]}
        onRun={async () => {}}
        onClose={() => setStepFor(null)}
        stamps={stamps}
        ids={ids}
        pictures={pictures}
        scripts={scripts}
        step={{
          ...(stepFor.index !== null ? { initial: editing.steps[stepFor.index]! } : {}),
          onPick: (command) => {
            setSteps(stepFor.index === null ? [...editing.steps, command] : editing.steps.map((s, i) => (i === stepFor.index ? command : s)));
            setStepFor(null);
          },
        }}
      />
    );

  const stepNames = editing.steps.map((s) => describeStep(s, { stamp: stampName }));
  const outcomeText = (o: SequenceLog['files'][number]['outcome']) => (o === 'done' ? msg('Done') : o === 'failed' ? msg('Failed') : msg('Stopped'));

  return (
    <div className="modal-backdrop" onMouseDown={running ? undefined : onClose}>
      <div
        className="modal scripts-dialog sequences-dialog"
        role="dialog"
        aria-label={msg('Sequences')}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape' && !running) onClose();
        }}
      >
        <div className="columns-head">
          <h3>{msg('Bulk Sequences')}</h3>
        </div>
        {log || running ? (
          <section className="sequence-log">
            <p>
              {running
                ? msg('Working… {count} of {count2} files finished', { count: log?.files.filter((f) => f.outcome === 'failed' || f.steps.length === editing.steps.length).length ?? 0, count2: ordered.length })
                : log!.cancelled
                  ? msg('Cancelled. Steps already done on a file keep their changes (with a revision before each, if kept).')
                  : msg('Done: {count} succeeded{value}.', { count: log!.files.filter((f) => f.outcome === 'done').length, value: log!.files.some((f) => f.outcome !== 'done') ? msg(', {count} failed', { count: log!.files.filter((f) => f.outcome !== 'done').length }) : '' })}
            </p>
            <ul className="batch-results">
              {(log?.files ?? []).map((f) => (
                <li key={f.fileId} className={f.outcome === 'done' ? 'ok' : 'failed'} data-outcome={f.outcome}>
                  <b>{f.outcome === 'done' ? '✓' : '✗'}</b> <span className="batch-file">{f.name}</span> <span className="sequence-outcome">{outcomeText(f.outcome)}</span>
                  <ol className="sequence-steps-log">
                    {f.steps.map((s) => (
                      <li key={s.step} className={s.ok ? 'ok' : 'failed'}>
                        {s.ok ? '✓' : '✗'} {stepNames[s.step]}: <span className="print-hint">{s.message}</span>
                      </li>
                    ))}
                  </ol>
                </li>
              ))}
            </ul>
            <div className="actions">
              <span className="spacer" />
              {running ? (
                <button type="button" className="btn" onClick={() => cancel.current?.abort()}>
                  {msg('Cancel')}
                </button>
              ) : (
                <>
                  <button type="button" className="btn" onClick={() => setLog(null)}>
                    {msg('Back')}
                  </button>
                  <button type="button" className="btn primary" onClick={onClose}>
                    {msg('Close')}
                  </button>
                </>
              )}
            </div>
          </section>
        ) : (
          <div className="scripts-body">
            <aside className="scripts-list" aria-label={msg('Saved sequences')}>
              <div className="hint-text">{msg('Saved in this profile')}</div>
              {saved.length === 0 && <p className="hint-text">{msg('None yet.')}</p>}
              {saved.map((s) => (
                <button key={s.id} type="button" className={`scripts-row${s.id === editing.id ? ' on' : ''}`} onClick={() => setEditing(s)}>
                  {s.name}
                </button>
              ))}
              <button type="button" className="btn small" onClick={() => setEditing({ id: newId(), name: msg('New sequence'), steps: [], keepRevisions: true })}>
                {msg('New')}
              </button>
              <button type="button" className="btn small" onClick={() => importInput.current?.click()}>
                {msg('Import…')}
              </button>
              <button type="button" className="btn small" disabled={!saved.length} onClick={() => onExport('Sequences.json', sequencesFile(saved))}>
                {msg('Export All…')}
              </button>
              <input
                ref={importInput}
                type="file"
                accept=".json,application/json"
                hidden
                aria-label={msg('Import sequences')}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  try {
                    const { sequences, dropped } = readSequencesFile(await file.text(), newId);
                    writeAll([...saved, ...sequences]);
                    setEditing(sequences[0]!);
                    setNotice(msg('Imported {count, plural, one {# sequence} other {# sequences}}{value}.', { count: sequences.length, value: dropped ? msg('; left out {dropped, plural, one {# step} other {# steps}} that could not be read', { dropped }) : '' }));
                  } catch (err) {
                    setNotice(err instanceof Error ? err.message : String(err));
                  }
                }}
              />
            </aside>
            <section className="scripts-edit sequence-edit">
              <input aria-label={msg('Sequence name')} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
              {notice && (
                <p className="print-hint" role="status">
                  {notice}
                </p>
              )}
              <ol className="sequence-steps" aria-label={msg('Steps')}>
                {editing.steps.map((s, i) => (
                  <li key={i} className="sequence-step">
                    <span className="sequence-step-name">{stepNames[i]}</span>
                    <span className="spacer" />
                    <button type="button" className="btn small flat" aria-label={msg('Move {name} up', { name: stepNames[i]! })} disabled={i === 0} onClick={() => move(i, -1)}>
                      ↑
                    </button>
                    <button type="button" className="btn small flat" aria-label={msg('Move {name} down', { name: stepNames[i]! })} disabled={i === editing.steps.length - 1} onClick={() => move(i, 1)}>
                      ↓
                    </button>
                    <button type="button" className="btn small flat" aria-label={msg('Change {name}', { name: stepNames[i]! })} onClick={() => setStepFor({ index: i, kind: s.kind })}>
                      {msg('Change…')}
                    </button>
                    <button type="button" className="btn small flat" aria-label={msg('Remove {name}', { name: stepNames[i]! })} onClick={() => setSteps(editing.steps.filter((_, k) => k !== i))}>
                      {msg('Remove')}
                    </button>
                  </li>
                ))}
                {!editing.steps.length && <li className="hint-text">{msg('No steps yet: add the first below.')}</li>}
              </ol>
              <label className="row">
                {msg('Add a step')}
                <select value="" aria-label={msg('Add a step')} onChange={(e) => e.target.value && setStepFor({ index: null, kind: e.target.value as BatchKind })}>
                  <option value="">{msg('Choose…')}</option>
                  {BATCH_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {batchLabel(k)}
                    </option>
                  ))}
                </select>
              </label>
              {editing.steps.some((s) => WRITES.has(s.kind)) && (
                <label className="check">
                  {keyed(msgParts('{input}Keep each file as it was as a revision before each step (Document › Revisions)', { input: <input type="checkbox" checked={editing.keepRevisions} onChange={(e) => setEditing({ ...editing, keepRevisions: e.target.checked })} /> }))}
                </label>
              )}
              <div className="row">
                <button type="button" className="btn" disabled={!dirty || !editing.name.trim()} onClick={save}>
                  {msg('Save to Profile')}
                </button>
                <button type="button" className="btn" disabled={!isSaved} onClick={remove}>
                  {msg('Delete')}
                </button>
                <button type="button" className="btn" disabled={!editing.steps.length} onClick={() => onExport(`${editing.name.replace(/[\\/:*?"<>|]+/g, '-') || 'Sequence'}.json`, sequencesFile([editing]))}>
                  {msg('Export…')}
                </button>
              </div>
              <BatchFiles files={files} sets={sets} groups={groups} chosen={chosen} onChange={setChosen} />
              {needPassword.map(({ id, record }) => (
                <label key={id} className="row">
                  {record!.token ? msg('PIN for {name}', { name: record!.name }) : msg('Password for {name}', { name: record!.name })}
                  <input type="password" autoComplete="off" value={passwords[id] ?? ''} onChange={(e) => setPasswords({ ...passwords, [id]: e.target.value })} />
                </label>
              ))}
              {problem && <p className="print-error">{problem}</p>}
              {!problem && hint && editing.steps.length > 0 && <p className="print-hint sequence-run-hint">{hint}</p>}
              <div className="actions">
                <span className="spacer" />
                <button type="button" className="btn" onClick={onClose}>
                  {msg('Close')}
                </button>
                <button type="button" className="btn primary" disabled={!canRun} onClick={() => void run()}>
                  {msg('Run on {count, plural, one {# file} other {# files}}', { count: ordered.length })}
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
