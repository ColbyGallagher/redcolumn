import './hosting.css';
import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import type { DesktopHostBridge, DesktopHostCheck, DesktopHostRefusal, DesktopHostState } from '../desktop/host';
import { Failed } from './Failed';
import { canStop, screenFor, type Details, type Flow, type Screen } from './model';
import type { HostNext } from './ownServer';
import { DetailsForm, Done, Intro, Progress, refusalText } from './SetupScreens';
import { HostOptions } from './HostOptions';
import { ConfirmStop, Status } from './StatusScreen';
import { useHostState } from './useHostState';

const EMPTY: Details = { displayName: '', name: '', email: '', password: '', again: '' };

function title(screen: Screen): string {
  switch (screen) {
    case 'details':
      return msg('Your details');
    case 'progress':
      return msg('Setting up hosting');
    case 'done':
      return msg('Hosting is ready');
    case 'failed':
      return msg('Hosting could not continue');
    case 'status':
      return msg('Hosting on this computer');
    default:
      return msg('Host on This Computer');
  }
}

interface Props {
  bridge: DesktopHostBridge;
  /** Goes to this computer's own server, `server`. `unsaved`: it could not without losing work. `gone`: it is not listed. */
  onGo?: (server: string, next: HostNext) => Promise<string>;
  onClose: () => void;
}

/** File › Host on This Computer…: setting hosting up, and what it is doing afterwards. */
export function HostDialog({ bridge, onGo, onClose }: Props) {
  const [state, setState] = useHostState(bridge);
  const [flow, setFlow] = useState<Flow>({ stage: 'intro', submitted: false, asked: false });
  const [check, setCheck] = useState<DesktopHostCheck | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [details, setDetails] = useState<Details>(EMPTY);
  const [refused, setRefused] = useState<DesktopHostRefusal | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  /** Raised to drop the answer of a setup that was cancelled. */
  const attempt = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const screen = screenFor(state, flow);
  const [confirming, setConfirming] = useState(false);
  // Nothing left to stop: the question goes away.
  const askingToStop = confirming && screen === 'status' && !!state && canStop(state);

  useEffect(() => {
    void bridge.check().then((found) => {
      setCheck(found);
      setDetails((d) => (d.displayName ? d : { ...d, displayName: found.computerName }));
    });
  }, [bridge]);

  // Focus moves with the steps, so that a screen reader starts at the new one.
  useEffect(() => {
    heading.current?.focus();
    setConfirming(false);
  }, [screen]);

  // A button that was pressed and is now gone or disabled leaves the focus on the page, where Escape
  // and Tab no longer reach the dialog. The question before stopping comes and goes this way too.
  // Looked at after every change: which one took the button away depends on what answered first.
  useEffect(() => {
    const at = document.activeElement;
    if (!busy && (!dialog.current?.contains(at) || at?.matches(':disabled'))) heading.current?.focus();
  });

  const setUp = async () => {
    const mine = ++attempt.current;
    const { again: _again, ...input } = details;
    setRefused(null);
    setCancelled(false);
    setFlow((f) => ({ ...f, submitted: true, asked: true }));
    // The password is not kept once it has been sent.
    setDetails((d) => ({ ...d, password: '', again: '' }));
    // The button that begins setup cannot be pressed until the terms are agreed to.
    const answer = await bridge.setUp({ ...input, termsAccepted: agreed }).catch(() => null);
    if (mine !== attempt.current) return;
    if (answer) setState(answer);
    setRefused(answer ? (answer.refused ?? null) : 'unexpected');
    setFlow((f) => ({ ...f, submitted: false }));
  };

  /** A request with one button: no second one until it is answered. */
  const request = async (work: () => Promise<DesktopHostState>) => {
    setBusy(true);
    setRefused(null);
    try {
      const answer = await work();
      setState(answer);
      setRefused(answer.refused ?? null);
      return answer;
    } catch {
      setRefused('unexpected');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    attempt.current++;
    const answer = await request(() => bridge.stop());
    setFlow((f) => ({ stage: f.asked ? 'details' : 'intro', submitted: false, asked: false }));
    if (answer?.phase === 'not-set-up') setCancelled(true);
  };

  const server = state?.server;
  const go =
    onGo && server
      ? (next: HostNext) => {
          setUnsaved(false);
          void onGo(server, next).then(
            (outcome) => {
              setUnsaved(outcome === 'unsaved');
              // Removed from the list since: it is added and signed in to again.
              if (outcome === 'gone') void request(() => bridge.connect());
            },
            () => setRefused('unexpected'),
          );
        }
      : undefined;

  const retry = async () => {
    const answer = await request(() => bridge.retry());
    if (answer?.phase === 'not-set-up') setFlow((f) => ({ ...f, stage: f.asked ? 'details' : 'intro', asked: false }));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog}
        className="modal host-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') onClose();
        }}
      >
        <h3 id="host-title" ref={heading} tabIndex={-1}>
          {title(screen)}
        </h3>
        {cancelled && (screen === 'intro' || screen === 'details') && (
          <p role="status">{msg('Setup was cancelled and nothing is running. Finished steps are kept, so setting up again is quicker.')}</p>
        )}
        {refused && (
          <p className="host-error" role="alert">
            {refusalText(refused)}
          </p>
        )}
        {unsaved && (
          <p className="host-error" role="alert">
            {msg('There are changes that are not saved yet. Save them, or sign in again so that they can be sent, then try again.')}
          </p>
        )}
        {screen === 'loading' && <p role="status">{msg('Loading…')}</p>}
        {screen === 'intro' && <Intro check={check} agreed={agreed} onAgree={setAgreed} onContinue={() => setFlow((f) => ({ ...f, stage: 'details' }))} onClose={onClose} />}
        {screen === 'details' && <DetailsForm values={details} onChange={setDetails} onBack={() => setFlow((f) => ({ ...f, stage: 'intro' }))} onSubmit={() => void setUp()} />}
        {screen === 'progress' && state && <Progress state={state} cancelling={busy} onCancel={() => void cancel()} onClose={onClose} />}
        {screen === 'done' && <Done ownHost={state?.ownHost} reachable={state?.reachable} onGo={go} onConnect={() => void request(() => bridge.connect())} onClose={onClose} />}
        {screen === 'failed' && state?.failure && <Failed failure={state.failure} busy={busy} onRetry={() => void retry()} onOpenLogs={() => void bridge.openLogs()} onClose={onClose} />}
        {screen === 'status' && state && !askingToStop && (
          <Status
            state={state}
            busy={busy}
            onStart={() => void request(() => bridge.start())}
            // A start that hangs is stopped without a question: nobody can be connected to it.
            onStop={() => (state.phase === 'running' || state.phase === 'backing-up' ? setConfirming(true) : void request(() => bridge.stop()))}
            // Where it is for the person to sign in (two-factor, say), to the screen that takes it.
            onConnect={() => (state.ownHost === 'needs_sign_in' && go ? go('sign-in') : void request(() => bridge.connect()))}
            onProjectCreation={(value) => void request(() => bridge.setProjectCreation(value))}
            onClose={onClose}
          >
            <HostOptions bridge={bridge} />
          </Status>
        )}
        {askingToStop && (
          <ConfirmStop
            people={state.people ?? 0}
            busy={busy}
            onKeep={() => setConfirming(false)}
            onStop={() => void request(() => bridge.stop()).then(() => setConfirming(false))}
          />
        )}
      </div>
    </div>
  );
}
