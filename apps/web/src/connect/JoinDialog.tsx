import { formattingLocale, msg } from '@nb/i18n';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ATTEMPT_MIN_MS } from './attempt';
import type { DesktopJoinBridge, DesktopJoinView } from '../desktop/host';
import { joinProblemText } from './joinWords';
import { FormField } from './FormField';
import { MfaCodeField, type MfaCodeMode } from './MfaCodeField';
import './connect.css';

export interface JoinDialogProps {
  bridge: DesktopJoinBridge;
  view: DesktopJoinView;
  onView: (view: DesktopJoinView) => void;
  /** The invite is accepted and the pages may connect: open what was joined. False when it cannot be. */
  onJoined: (view: Extract<DesktopJoinView, { step: 'done' }>) => Promise<boolean>;
  onClose: () => void;
}

/**
 * Joining a workspace hosted on someone's computer. The desktop app does the joining (join.ts there);
 * this shows where it has got to and passes on what the person types.
 */
export function JoinDialog({ bridge, view, onView, onJoined, onClose }: JoinDialogProps) {
  const [busy, setBusy] = useState(false);
  /** A request that must not be abandoned half way: Cancel waits for it. */
  const [committing, setCommitting] = useState(false);
  const [link, setLink] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeMode, setCodeMode] = useState<MfaCodeMode>('authenticator');
  /** Chosen with the buttons; null: whatever suits the invite. */
  const [existing, setExisting] = useState<boolean | null>(null);
  const [otherAccount, setOtherAccount] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  /** Counts the answers, so that the same problem a second time is a new alert, and read out. */
  const [answers, setAnswers] = useState(0);
  const [answeredAt, setAnsweredAt] = useState(0);
  const dialog = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  /** A request is out. A ref, to be read after waiting for something else. */
  const inFlight = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const send = async (request: () => Promise<DesktopJoinView>, commit = false) => {
    setBusy(true);
    setCommitting(commit);
    inFlight.current = true;
    // Seen to be working, however fast the answer: a second failure is not taken for no press at all.
    const seen = new Promise((resolve) => setTimeout(resolve, ATTEMPT_MIN_MS));
    const next = await request().catch(() => null);
    if (next && next.step !== 'none' && next.step !== 'done' && next.problem) await seen;
    if (!alive.current) return;
    setAnsweredAt(Date.now());
    inFlight.current = false;
    setBusy(false);
    setCommitting(false);
    setAnswers((n) => n + 1);
    if (next) onView(next);
  };

  const cancel = async () => {
    if (committing) return;
    // Waiting only for the reload: there is nothing to give up, so this is Later.
    if (view.step === 'done' && view.reload) return onClose();
    const next = await bridge.cancel().catch(() => null);
    if (!next || next.step === 'none') return onClose();
    // A join still there with a request out is one being accepted: too late to cancel.
    if (inFlight.current && next.step !== 'done') setCommitting(true);
    onView(next);
  };
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      void cancelRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const computer = view.step === 'none' ? null : view.computer;
  const problem = view.step === 'none' || view.step === 'done' ? undefined : view.problem;
  const hasAccount = view.step === 'invite' && view.hasAccount;
  const signingIn = existing ?? hasAccount;
  const current = view.step === 'invite' && !otherAccount ? view.current : null;
  const invited = view.step === 'invite' ? view.email : null;
  const currentFits = !!current && (!invited || invited.toLowerCase() === current.email.toLowerCase());

  // The cursor goes to the first thing to fill in, and stays in the dialog as its contents change. A
  // link can open while someone is typing: the first screen puts it where a key press contacts nothing.
  useEffect(() => {
    if (busy) return;
    const box = dialog.current;
    const first =
      view.step === 'confirm'
        ? box?.querySelector<HTMLElement>('[data-cancel]')
        : (box?.querySelector<HTMLElement>('input:not([readonly])') ?? box?.querySelector<HTMLElement>('.btn.primary') ?? box?.querySelector<HTMLElement>('.btn'));
    first?.focus();
  }, [view.step, signingIn, currentFits, problem, busy]);

  // What was typed for one step does not wait around for another.
  useEffect(() => {
    setCode('');
    setCodeMode('authenticator');
    if (view.step !== 'invite' && view.step !== 'used') setPassword('');
    if (view.step === 'none' || view.step === 'failed') {
      setName('');
      setEmail('');
      setExisting(null);
      setOtherAccount(false);
    }
  }, [view.step]);

  const joinedRef = useRef(onJoined);
  joinedRef.current = onJoined;
  const ready = view.step === 'done' && !view.reload ? view : null;
  useEffect(() => {
    if (!ready) return;
    setOpenFailed(false);
    void joinedRef
      .current(ready)
      .catch(() => false)
      .then((opened) => {
        if (!opened && alive.current) setOpenFailed(true);
      });
  }, [ready]);

  const submit = (request: () => Promise<DesktopJoinView>, commit: boolean) => (e: FormEvent) => {
    e.preventDefault();
    if (!busy) void send(request, commit);
  };

  const cancelButton = (label = msg('Cancel')) => (
    <button type="button" className="btn" data-cancel disabled={committing} onClick={() => void cancel()}>
      {label}
    </button>
  );

  const alert = problem && (
    <div key={answers} className="connect-error" role="alert">
      {joinProblemText(problem, computer)}
      {problem === 'unreachable' && answeredAt > 0 && ` ${msg('Last tried {time}.', { time: new Intl.DateTimeFormat(formattingLocale(), { timeStyle: 'medium' }).format(new Date(answeredAt)) })}`}
    </div>
  );

  // What is wrong with one thing typed is said under its box.
  const fieldOf = problem === 'credentials' || problem === 'password-short' ? 'password' : problem === 'invalid-email' ? 'email' : problem === 'invalid-name' && !signingIn ? 'name' : null;
  const under = (field: 'name' | 'email' | 'password') => (fieldOf === field && problem ? joinProblemText(problem, computer) : undefined);

  let title = msg('Join a Shared Workspace');
  let body: ReactNode;

  if (view.step === 'none') {
    body = (
      <form className="connect-form" onSubmit={submit(() => bridge.read(link), false)}>
        <FormField label={msg('Join link')} required autoComplete="off" spellCheck={false} value={link} onChange={setLink} />
        <p className="connect-muted">{msg('Paste the link the person hosting the workspace sent you.')}</p>
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy || !link.trim()}>
            {msg('Continue')}
          </button>
          {cancelButton()}
        </div>
      </form>
    );
  } else if (view.step === 'confirm') {
    title = msg('Join a workspace on {computer}?', { computer: view.computer });
    body = (
      <div className="connect-stack">
        <p className="connect-muted">
          {msg(
            'This name comes from the link, so it does not prove whose computer it is. Nothing has been sent to it yet. Join only if someone you know told you to expect this link.',
          )}
        </p>
        {alert}
        <div className="connect-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void send(() => bridge.connect())}>
            {busy && <span className="retry-spinner" aria-hidden="true" />}
            {busy ? msg('Connecting…') : problem ? msg('Try again') : msg('Join')}
          </button>
          {cancelButton()}
        </div>
      </div>
    );
  } else if (view.step === 'invite') {
    title = msg('Join {computer}?', { computer: view.computer });
    const intro = <p>{view.project ? msg('You were invited to {project}.', { project: view.project }) : msg('You were invited to a project.')}</p>;
    if (current && currentFits) {
      body = (
        <div className="connect-stack">
          {intro}
          <p className="connect-muted">{msg('You are signed in there as {name} ({email}).', { name: current.name, email: current.email })}</p>
          {alert}
          <div className="connect-actions">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void send(() => bridge.accept(), true)}>
              {busy ? msg('Joining…') : msg('Join')}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setOtherAccount(true)}>
              {msg('Use another account')}
            </button>
            {cancelButton()}
          </div>
        </div>
      );
    } else {
      const address = invited ?? email;
      body = (
        <form
          className="connect-form"
          onSubmit={submit(() => (signingIn ? bridge.signIn(address, password) : bridge.create(name, address, password)), !signingIn)}
        >
          {intro}
          {current && invited && (
            <p className="connect-muted">
              {msg('This invite is for {invited}, and you are signed in there as {email}. Sign in as {invited} to accept it.', {
                invited,
                email: current.email,
              })}
            </p>
          )}
          <p className="connect-muted">
            {signingIn
              ? msg('Your password is sent to {computer}. Use the one you chose for this workspace.', { computer: view.computer })
              : msg('This makes an account on {computer}. The password you type is sent to that computer, so use one you do not use anywhere else.', {
                  computer: view.computer,
                })}
          </p>
          {!signingIn && <FormField label={msg('Name')} autoComplete="name" required maxLength={200} value={name} onChange={setName} error={under('name')} errorKey={answers} alert />}
          <FormField label={msg('Email')} type="email" autoComplete="username" required readOnly={!!invited} value={address} onChange={setEmail} error={under('email')} errorKey={answers} alert />
          <FormField
            label={msg('Password')}
            type="password"
            autoComplete={signingIn ? 'current-password' : 'new-password'}
            required
            minLength={signingIn ? undefined : 8}
            value={password}
            onChange={setPassword}
            error={under('password')} errorKey={answers}
            alert
          />
          {!fieldOf && alert}
          <div className="connect-actions">
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? msg('Joining…') : signingIn ? msg('Sign in and join') : msg('Create account and join')}
            </button>
            {cancelButton()}
          </div>
          <button type="button" className="btn connect-link" disabled={busy} onClick={() => setExisting(!signingIn)}>
            {signingIn ? msg('I am new here') : msg('I already have an account')}
          </button>
        </form>
      );
    }
  } else if (view.step === 'used') {
    title = msg('Join {computer}?', { computer: view.computer });
    body = (
      <form className="connect-form" onSubmit={submit(() => bridge.signIn(email, password), false)}>
        <p>{msg('This link has already been used. If you joined with it, sign in.')}</p>
        <p className="connect-muted">{msg('Your password is sent to {computer}. Use the one you chose for this workspace.', { computer: view.computer })}</p>
        <FormField label={msg('Email')} type="email" autoComplete="username" required value={email} onChange={setEmail} error={under('email')} errorKey={answers} alert />
        <FormField label={msg('Password')} type="password" autoComplete="current-password" required value={password} onChange={setPassword} error={under('password')} errorKey={answers} alert />
        {!fieldOf && alert}
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? msg('Joining…') : msg('Sign in and join')}
          </button>
          {cancelButton()}
        </div>
      </form>
    );
  } else if (view.step === 'save') {
    title = msg('Join {computer}?', { computer: view.computer });
    body = (
      <div className="connect-stack">
        {alert}
        <div className="connect-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void send(() => bridge.save(), true)}>
            {busy && <span className="retry-spinner" aria-hidden="true" />}
            {busy ? msg('Joining…') : msg('Try again')}
          </button>
          {cancelButton()}
        </div>
      </div>
    );
  } else if (view.step === 'code') {
    title = msg('Join {computer}?', { computer: view.computer });
    body = (
      <form className="connect-form" onSubmit={submit(() => bridge.code(code), false)}>
        <p className="connect-muted">{msg('Two-factor authentication is on for this account.')}</p>
        <MfaCodeField mode={codeMode} onModeChange={setCodeMode} value={code} onChange={setCode} />
        {alert}
        <div className="connect-actions">
          <button type="submit" className="btn primary" disabled={busy || code.trim() === ''}>
            {busy ? msg('Joining…') : msg('Verify and join')}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void send(() => bridge.restart())}>
            {msg('Start again')}
          </button>
          {cancelButton()}
        </div>
      </form>
    );
  } else if (view.step === 'done') {
    title = msg('You have joined {computer}', { computer: view.computer });
    body = (
      <div className="connect-stack">
        {view.reload ? (
          <>
            <p role="status">{msg('Reload to finish. Save any open documents first.')}</p>
            {unsaved && (
              <div className="connect-error" role="alert">
                {msg(
                  'There are changes that are not saved yet. Choose Later, save them (or sign in again so that they can be sent), then open File > Join a Shared Workspace… to finish.',
                )}
              </div>
            )}
            <div className="connect-actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => void bridge.reload().then((done) => alive.current && setUnsaved(!done))}
              >
                {msg('Reload to finish')}
              </button>
              {/* The join is kept: the command shows this again. */}
              <button type="button" className="btn" onClick={onClose}>
                {msg('Later')}
              </button>
            </div>
          </>
        ) : (
          <>
            {openFailed ? (
              <div className="connect-error" role="alert">
                {msg('The project could not be opened. Open it from the Collaborate panel.')}
              </div>
            ) : (
              <p role="status">{msg('Opening the project…')}</p>
            )}
            <div className="connect-actions">{cancelButton(msg('Close'))}</div>
          </>
        )}
      </div>
    );
  } else {
    title = msg('Could not join');
    body = (
      <div className="connect-stack">
        <div className="connect-error" role="alert">
          {joinProblemText(view.problem, view.computer)}
        </div>
        <div className="connect-actions">
          <button type="button" className="btn primary" onClick={() => void send(() => bridge.cancel())}>
            {msg('Paste another link')}
          </button>
          {cancelButton(msg('Close'))}
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop">
      <div ref={dialog} className="modal join-dialog" role="dialog" aria-modal="true" aria-labelledby="join-title">
        <h3 id="join-title">{title}</h3>
        {body}
      </div>
    </div>
  );
}
