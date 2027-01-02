import './hosting.css';
import { msg } from '@nb/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopHostAccountInput, DesktopHostBridge, DesktopHostCheck, DesktopHostRefusal, DesktopHostState } from '../desktop/host';
import { networkTrouble, stepUndone } from './attention';
import { AttentionNotice } from './AttentionNotice';
import { setOnlyThisComputer } from './onlyThisComputer';
import { HOSTING_LOOK_AGAIN, useAttention } from './useAttention';
import { AccountForm, Accounts, SignInStep } from './AccountScreens';
import { BackupDialog, type BackupPanel } from './BackupDialog';
import { BackupSummary } from './BackupSummary';
import { restoreWaiting } from './bridge';
import { Failed } from './Failed';
import { Progress, StepList, UpdateStep } from './ProgressView';
import { canStop, runFinished, screenFor, signInPending, waitsForFolder, type Details, type Flow, type Screen } from './model';
import type { HostNext } from './ownServer';
import { DetailsForm, Done, Intro, refusalText } from './SetupScreens';
import { HostOptions } from './HostOptions';
import { NetworkPanel } from './NetworkPanel';
import { Remove } from './RemoveScreen';
import { ConfirmStop, Status } from './StatusScreen';
import { useHostNetwork } from './useHostNetwork';
import { useHostState } from './useHostState';

/** How long a finished start stays on show. */
const LINGER_MS = 1500;

const EMPTY: Details = { displayName: '', name: '', email: '', password: '', again: '' };

function title(screen: Screen, firstSetup: boolean): string {
  switch (screen) {
    case 'details':
      return msg('Your details');
    case 'progress':
      return firstSetup ? msg('Setting up hosting') : msg('Starting hosting');
    case 'network':
      return msg('Let others connect');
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
  /** Opened to reset a password, from the sign-in screen. */
  reset?: boolean;
}

/** What is on show in place of hosting itself: the account before a start, or the list of accounts. */
type AccountPanel = { at: 'before'; then: 'start' | 'takeUp' } | { at: 'accounts'; signIn: boolean };

/** File › Host on This Computer…: setting hosting up, and what it is doing afterwards. */
export function HostDialog({ bridge, onGo, onClose, reset }: Props) {
  const [state, setState] = useHostState(bridge);
  const [flow, setFlow] = useState<Flow>({ stage: 'intro', submitted: false, asked: false });
  const [check, setCheck] = useState<DesktopHostCheck | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [details, setDetails] = useState<Details>(EMPTY);
  const [refused, setRefused] = useState<DesktopHostRefusal | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  /** A stop has been asked for from the list of steps. The start it ends may still be unanswered. */
  const [stopping, setStopping] = useState(false);
  /** The backup screens gone through, so that Back goes back through them. */
  const [panels, setPanels] = useState<BackupPanel[]>([]);
  const panel = panels.at(-1) ?? null;
  const openPanel = useCallback((next: BackupPanel) => setPanels((all) => [...all, next]), []);
  /** What was typed about the account, apart from its password, kept while other screens are on show. */
  const typed = useRef({ name: '', email: '' });
  const [account, setAccount] = useState<AccountPanel | null>(null);
  /** "Not now" at the sign-in step. */
  const [notNow, setNotNow] = useState(false);
  /** A password reset was asked for before hosting had started. */
  const [forgot, setForgot] = useState(!!reset);
  /** Whether setup has offered backups, which comes before it says that hosting is ready. */
  const [offered, setOffered] = useState(false);
  const [removing, setRemoving] = useState(false);
  /** Removing is under way: the window is not closed, so that what it answers is seen. */
  const [held, setHeld] = useState(false);
  const close = () => void (held || onClose());
  const [removed, setRemoved] = useState<'keep' | 'delete' | null>(null);
  /** Raised to drop the answer of a setup that was cancelled. */
  const attempt = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const controls = useHostNetwork(bridge, state);
  // Asked again when a backup screen is left: what was done there is told by nothing else.
  const attention = useAttention(bridge, state, panels.length);
  const trouble = networkTrouble(state);
  const oneMore = stepUndone(state, attention.onlyHere);
  useEffect(() => () => void window.dispatchEvent(new Event(HOSTING_LOOK_AGAIN)), []);
  const base = screenFor(state, { ...flow, allowing: controls.asking, notNow });
  // A later start shows its finished list for a moment before the status.
  const [watched, setWatched] = useState(false);
  if (base === 'progress' && !watched) setWatched(true);
  const lingering = watched && base === 'status' && runFinished(state);
  const screen: Screen = lingering ? 'progress' : base;
  const waitsForOthers = lingering && oneMore;
  useEffect(() => {
    if (!watched || base === 'progress') return;
    if (!lingering) return setWatched(false);
    // Stays until it is seen to or put off.
    if (oneMore) return;
    const timer = setTimeout(() => setWatched(false), LINGER_MS);
    return () => clearTimeout(timer);
  }, [watched, base, lingering, oneMore]);
  const firstSetup = state?.run ? state.run.kind === 'setup' : flow.submitted || state?.phase === 'downloading' || state?.phase === 'setting-up';
  const [confirming, setConfirming] = useState(false);
  // Nothing left to stop: the question goes away.
  const askingToStop = confirming && screen === 'status' && !!state && canStop(state);

  // A restore that runs, or that ended while the window was closed, is what there is to see.
  useEffect(() => {
    // Under it are the backups, which is where seeing how a restore went leads.
    void restoreWaiting(bridge).then((waiting) => waiting && setPanels([{ at: 'home' }, { at: 'restore' }]), () => {});
  }, [bridge]);

  const look = useCallback(
    () =>
      void bridge.check().then((found) => {
        setCheck(found);
        setDetails((d) => (d.displayName ? d : { ...d, displayName: found.computerName }));
      }),
    [bridge],
  );
  useEffect(() => look(), [look]);
  const removalInfo = useCallback(() => bridge.removalInfo(), [bridge]);

  // Focus moves with the steps, so that a screen reader starts at the new one.
  useEffect(() => {
    heading.current?.focus();
    setConfirming(false);
  }, [screen, panel, offered, account?.at]);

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
    setRemoved(null);
    // A new setup: what was chosen for the one before is not chosen for it.
    setOnlyThisComputer(false);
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
    setStopping(true);
    const answer = await request(() => bridge.stop());
    setStopping(false);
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

  /** Starts, or takes up kept data, signing in with `input` once the server is up. */
  const begin = async (then: 'start' | 'takeUp', input?: DesktopHostAccountInput) => {
    setAccount(null);
    setNotNow(false);
    const answer = await request(() => (then === 'start' ? bridge.start(input) : bridge.takeUp(input)));
    if (then === 'takeUp' && answer && !answer.refused) {
      setRemoved(null);
      setOnlyThisComputer(false);
    }
  };

  /** The account is asked for first, unless this app is signed in already. */
  const beginAsking = async (then: 'start' | 'takeUp') => {
    setForgot(false);
    const signedIn = await bridge.accountState().then((a) => a.signedIn, () => false);
    if (signedIn) await begin(then);
    else setAccount({ at: 'before', then });
  };

  // The accounts can be read once the database is up, so a reset asked for before that waits for it.
  const toStart = useRef(!!reset);
  useEffect(() => {
    if (!state) return;
    if (forgot && (state.phase === 'running' || state.phase === 'backing-up')) {
      setForgot(false);
      setAccount({ at: 'accounts', signIn: true });
    } else if (toStart.current && state.phase === 'stopped') void begin('start');
    if (state.phase !== 'not-set-up') toStart.current = false;
  });

  // The start that waits for a backup folder carries on by itself once one is set: on the way back from
  // the backup screens, or when the window is opened again.
  const waiting = !!state && waitsForFolder(state);
  const carrying = useRef(false);
  useEffect(() => {
    if (!waiting || panel) {
      carrying.current = false;
      return;
    }
    void bridge.backupStatus().then(
      (status) => {
        if (!status.folder || carrying.current) return;
        carrying.current = true;
        void retry();
      },
      () => {},
    );
  }, [bridge, waiting, panel]);

  /** Hosting stays stopped, with nothing changed and nothing waiting for it. */
  const notUpdate = () => {
    setForgot(false);
    void request(() => bridge.stop());
  };

  const afterRemoval = (answer: DesktopHostState, data: 'keep' | 'delete') => {
    setState(answer);
    setRemoving(false);
    setRefused(null);
    setOffered(false);
    setFlow({ stage: 'intro', submitted: false, asked: false });
    // Where not everything could be deleted, the failure says what is left.
    setRemoved(answer.phase === 'not-set-up' ? data : null);
    look();
  };

  // Backups have screens of their own. Setup goes through them once, and they can be put off there.
  const backups: BackupPanel | null = panel ?? ((screen === 'network' || screen === 'done') && !offered ? { at: 'folder', setup: true } : null);
  const leaveBackups = () => {
    setPanels([]);
    // Setup has had its offer of backups only where setup had got that far.
    if (screen === 'network' || screen === 'done') setOffered(true);
  };
  const backFromBackups = () => (panels.length > 1 ? setPanels(panels.slice(0, -1)) : leaveBackups());
  if (backups) return <BackupDialog bridge={bridge} state={state} panel={backups} onPanel={openPanel} onBack={backFromBackups} onLeave={leaveBackups} onClose={onClose} agreed={agreed} />;

  const accountTitle = account?.at === 'before' ? msg('Your account on this computer') : account ? msg('Accounts') : null;

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div
        ref={dialog}
        className="modal host-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="host-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') close();
        }}
      >
        <h3 id="host-title" ref={heading} tabIndex={-1}>
          {removing ? msg('Stop hosting on this computer') : (accountTitle ?? (screen === 'progress' && !state?.run && state && signInPending(state) ? msg('Sign this app in') : title(screen, firstSetup)))}
        </h3>
        {removing ? (
          <Remove bridge={bridge} people={state?.people ?? 0} onCancel={() => setRemoving(false)} onRemoved={afterRemoval} onShowKey={() => openPanel({ at: 'folder', key: true, setup: true })} onBusy={setHeld} />
        ) : account?.at === 'before' ? (
          <AccountForm
            titled
            kept={typed.current}
            problem={null}
            onSignIn={(input) => void begin(account.then, input)}
            onCreate={(input) => void begin(account.then, input)}
            // The accounts can be read only once the database is up.
            onForgot={() => {
              setForgot(true);
              void begin(account.then);
            }}
            onBack={() => setAccount(null)}
            backLabel={msg('Back')}
          />
        ) : account ? (
          <Accounts bridge={bridge} signIn={account.signIn} onBack={() => setAccount(null)} onReset={account.signIn ? () => setAccount(null) : undefined} />
        ) : (
          <>
            {state?.busy === 'remove' && <p role="status">{msg('Removing hosting…')}</p>}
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
            {screen === 'intro' && <Intro check={check} agreed={agreed} onAgree={setAgreed} onContinue={() => setFlow((f) => ({ ...f, stage: 'details' }))} onRestore={() => openPanel({ at: 'restore' })} onClose={onClose} removed={removed} busy={busy} onTakeUp={() => void beginAsking('takeUp')} />}
            {screen === 'details' && <DetailsForm values={details} onChange={setDetails} onBack={() => setFlow((f) => ({ ...f, stage: 'intro' }))} onSubmit={() => void setUp()} />}
            {screen === 'progress' && state && <Progress state={state} oneMore={waitsForOthers} cancelling={stopping} onCancel={() => void cancel()} onStop={() => { setStopping(true); void request(() => bridge.stop()).then(() => setStopping(false)); }} onClose={onClose}>
              {waitsForOthers ? (
                <NetworkPanel controls={controls} step>
                  <button type="button" className="btn" onClick={onClose}>
                    {msg('Close')}
                  </button>
                  <button type="button" className="btn" disabled={controls.asking} onClick={() => setOnlyThisComputer(true)}>
                    {msg('Only this computer for now')}
                  </button>
                </NetworkPanel>
              ) : waitsForFolder(state) ? <UpdateStep busy={busy} onChoose={() => openPanel({ at: 'folder' })} onNotNow={notUpdate} /> : signInPending(state) ? <SignInStep kept={typed.current} bridge={bridge} state={state} onForgot={() => setAccount({ at: 'accounts', signIn: true })} onState={setState} onNotNow={() => setNotNow(true)} /> : null}
            </Progress>}
            {screen === 'network' && (
              <>
                {state?.run && <StepList run={state.run} recovering={false} more />}
                <NetworkPanel controls={controls} step>
                  <button
                    type="button"
                    className="btn"
                    disabled={controls.asking}
                    onClick={() => {
                      setOnlyThisComputer(true);
                      setFlow((f) => ({ ...f, networkDone: true }));
                    }}
                  >
                    {msg('Only this computer for now')}
                  </button>
                </NetworkPanel>
              </>
            )}
            {screen === 'done' && <Done ownHost={state?.ownHost} reachable={state?.reachable} shut={state?.others === 'shut'} unsure={state?.others === 'unsure'} onGo={go} onConnect={() => setNotNow(false)} onClose={onClose} backups={state && <BackupSummary bridge={bridge} state={state} onOpen={openPanel} />} />}
            {screen === 'failed' && state?.run && <StepList run={state.run} recovering={false} />}
            {screen === 'failed' && state?.failure && <Failed failure={state.failure} updateRefused={state.updateRefused} onPanel={openPanel} busy={busy} onRetry={() => void retry()} onOpenLogs={() => void bridge.openLogs()} onBackups={() => openPanel({ at: 'home' })} onClose={onClose} removalInfo={removalInfo} />}
            {screen === 'status' && state && !askingToStop && (
              <Status
                state={state}
                busy={busy}
                controls={controls}
                attention={
                  <AttentionNotice
                    items={attention.items}
                    controls={controls}
                    onFix={(id) => openPanel(id === 'recovery_key' ? { at: 'folder', key: true } : id === 'update' || id === 'backup_folder' ? { at: 'folder' } : { at: 'home' })}
                    onOnlyThisComputer={() => setOnlyThisComputer(true)}
                  />
                }
                allowAbove={attention.items.some((item) => item.id === 'network')}
                onlyHere={!!trouble && attention.onlyHere}
                onStart={() => void beginAsking('start')}
                // A start that hangs is stopped without a question: nobody can be connected to it.
                onStop={() => (state.phase === 'running' || state.phase === 'backing-up' ? setConfirming(true) : void request(() => bridge.stop()))}
                // Back to the sign-in step, in this window.
                onConnect={() => setNotNow(false)}
                onAccounts={() => setAccount({ at: 'accounts', signIn: false })}
                onProjectCreation={(value) => void request(() => bridge.setProjectCreation(value))}
                onClose={onClose}
                backups={<BackupSummary bridge={bridge} state={state} onOpen={openPanel} />}
                onRemove={() => {
                  setRefused(null);
                  setRemoving(true);
                }}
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
          </>
        )}
      </div>
    </div>
  );
}
