import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import { describeNoAppSignIn, describeSignOutFailure } from '../connect/authErrors';
import { browserSignIn } from '../connect/desktopServer';
import type { ServerModeConfig } from '../connect/config';
import { signInMethod } from '../connect/directSignIn';
import { DirectSignInForm } from '../connect/DirectSignInForm';
import { SignInForm } from '../connect/SignInForm';
import '../connect/connect.css';
import { desktop } from '../desktop/host';
import type { ServerWorkspace } from './serverWorkspace';
import { SignInHeading } from './SignInHeading';
import { useServerWorkspace } from './useServerWorkspace';
import { useUnreachableText } from './useUnreachableText';
import './review.css';

export interface SignInPromptProps {
  config: ServerModeConfig;
  workspace: ServerWorkspace;
  /** Gives Sign in the focus as it appears, for when the button that had it has gone. */
  focusButton?: boolean;
  /** Someone has signed in here, so this is about to be replaced. */
  onSignedIn?: () => void;
}

/** What the Projects panel and the server's views show while nobody is signed in. */
export function SignInPrompt({ config, workspace, focusButton = false, onSignedIn }: SignInPromptProps) {
  const { signOutFailed, needsServer } = useServerWorkspace(workspace);
  const unreachable = useUnreachableText(workspace);
  const [signingIn, setSigningIn] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const desktopServers = desktop()?.servers;
  /** The key of a server that turned out not to take a password here. */
  const [directOff, setDirectOff] = useState<string | null>(null);
  const method = directOff === workspace.storageKey ? 'unsupported' : signInMethod(config, workspace.remoteServer);
  const refusal = useRef<HTMLDivElement>(null);
  // By server too, and apart from `signingIn`: an open form must not leave the next server's button waiting.
  const [formFor, setFormFor] = useState<string | null>(null);

  useEffect(() => {
    if (focusButton) (button.current ?? refusal.current)?.focus();
  }, [focusButton]);
  // It has taken the form's place.
  useEffect(() => {
    if (directOff) refusal.current?.focus();
  }, [directOff]);

  const signInDesktop = async () => {
    if (!desktopServers || signingIn) return;
    setDesktopError(null);
    setSigningIn(true);
    try {
      // Named by its key, not `config.origin`: a hosted server may have left that address.
      const signedIn = await browserSignIn(workspace, desktopServers);
      if (!signedIn) return;
      onSignedIn?.();
      workspace.signedIn(signedIn);
    } catch (err) {
      setDesktopError(err instanceof Error ? err.message : msg('Sign-in failed.'));
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="server-projects-prompt">
      {signOutFailed && (
        <div className="connect-error" role="alert">
          {describeSignOutFailure()}
        </div>
      )}
      {desktopError && (
        <div className="connect-error" role="alert">
          {desktopError}
        </div>
      )}
      {needsServer && (
        <div className="server-offline" role="status" data-testid="offline-sign-in">
          <p>{unreachable}</p>
          {msg("Offline. You can't sign in until the server can be reached. Changes not yet sent stay on this device until the same person signs in again.")}
        </div>
      )}
      <SignInHeading config={config} workspace={workspace} level="h3" />
      <p>{msg('Sign in to see your server projects.')}</p>
      {desktopServers && method === 'form' ? (
        formFor === workspace.storageKey ? (
          <DirectSignInForm
            key={workspace.storageKey}
            workspace={workspace}
            bridge={desktopServers}
            autoFocus
            onSigningIn={onSignedIn}
            onOff={() => setDirectOff(workspace.storageKey)}
          />
        ) : (
          <button ref={button} type="button" className="btn primary" onClick={() => setFormFor(workspace.storageKey)}>
            {msg('Sign in')}
          </button>
        )
      ) : desktopServers && method === 'unsupported' ? (
        <div ref={refusal} className="connect-error" role="alert" tabIndex={-1}>
          {describeNoAppSignIn()}
        </div>
      ) : desktopServers ? (
        <button ref={button} type="button" className="btn primary" disabled={signingIn} onClick={() => void signInDesktop()}>
          {signingIn ? msg('Waiting for browser sign-in…') : msg('Sign in in browser')}
        </button>
      ) : (
        (config.auth.local || (config.authProviders?.length ?? 0) > 0) &&
        (signingIn ? (
          <SignInForm
            workspace={workspace}
            authProviders={config.authProviders}
            localAuth={config.auth.local}
            autoFocus
            onSigningIn={onSignedIn}
          />
        ) : (
          <button ref={button} type="button" className="btn primary" onClick={() => setSigningIn(true)}>
            {msg('Sign in')}
          </button>
        ))
      )}
    </div>
  );
}
