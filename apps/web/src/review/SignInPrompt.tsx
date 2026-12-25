import { msg } from '@nb/i18n';
import { useEffect, useRef, useState } from 'react';
import { describeAuthError, describeSignOutFailure } from '../connect/authErrors';
import type { ServerModeConfig } from '../connect/config';
import { usesDirectSignIn } from '../connect/directSignIn';
import { DirectSignInForm } from '../connect/DirectSignInForm';
import { SignInForm } from '../connect/SignInForm';
import '../connect/connect.css';
import { desktop } from '../desktop/host';
import type { ServerWorkspace } from './serverWorkspace';
import { useServerWorkspace } from './useServerWorkspace';
import './review.css';

export interface SignInPromptProps {
  config: ServerModeConfig;
  workspace: ServerWorkspace;
  /** Gives Sign in the focus as it appears, for when the button that had it has gone. */
  focusButton?: boolean;
}

/** What the Projects panel and the server's views show while nobody is signed in. */
export function SignInPrompt({ config, workspace, focusButton = false }: SignInPromptProps) {
  const { signOutFailed, needsServer } = useServerWorkspace(workspace);
  const [signingIn, setSigningIn] = useState(false);
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const desktopServers = desktop()?.servers;
  /** A server that turned out not to take a password here, by its key, and what was said. */
  const [directOff, setDirectOff] = useState<{ server: string; message: string } | null>(null);
  const off = directOff?.server === workspace.storageKey ? directOff : null;
  const direct = !off && usesDirectSignIn(config, workspace.remoteServer);
  // By server too, and apart from `signingIn`: an open form must not leave the next server's button waiting.
  const [formFor, setFormFor] = useState<string | null>(null);

  useEffect(() => {
    if (focusButton) button.current?.focus();
  }, [focusButton]);

  const signInDesktop = async () => {
    if (!desktopServers || signingIn) return;
    setDesktopError(null);
    setSigningIn(true);
    try {
      // Named by its key, not `config.origin`: a hosted server may have left that address.
      const result = await desktopServers.signIn(workspace.storageKey);
      workspace.signedIn(result.user);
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
      {(desktopError ?? off?.message) && (
        <div className="connect-error" role="alert">
          {desktopError ?? off?.message}
        </div>
      )}
      {needsServer && (
        <div className="server-offline" role="status" data-testid="offline-sign-in">
          {msg("Offline. You can't sign in until the server can be reached. Changes not yet sent stay on this device until the same person signs in again.")}
        </div>
      )}
      <p>{msg('Sign in to see your server projects.')}</p>
      {desktopServers && direct ? (
        formFor === workspace.storageKey ? (
          <DirectSignInForm
            key={workspace.storageKey}
            workspace={workspace}
            bridge={desktopServers}
            autoFocus
            onOff={(err) => {
              setDirectOff({ server: workspace.storageKey, message: describeAuthError(err) });
            }}
          />
        ) : (
          <button ref={button} type="button" className="btn primary" onClick={() => setFormFor(workspace.storageKey)}>
            {msg('Sign in')}
          </button>
        )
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
