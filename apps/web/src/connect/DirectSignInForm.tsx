import type { DesktopServersBridge } from '../desktop/host';
import type { ServerWorkspace } from '../review/serverWorkspace';
import { ServerClientError } from './client';
import { directSignInClient } from './directSignIn';
import { SignInForm } from './SignInForm';

export interface DirectSignInFormProps {
  workspace: ServerWorkspace;
  bridge: Pick<DesktopServersBridge, 'signInDirect' | 'signInCode'>;
  autoFocus?: boolean;
  onSigningIn?: () => void;
  /** The server turned out not to take this: show the browser button, with why. */
  onOff: (error: unknown) => void;
}

/** SignInForm, sent through the desktop app. Give it the server's key as `key`, so that nothing typed for one reaches another. */
export function DirectSignInForm({ workspace, bridge, autoFocus, onSigningIn, onOff }: DirectSignInFormProps) {
  return (
    <SignInForm
      workspace={workspace}
      client={directSignInClient(bridge, workspace)}
      clearPasswordOnError
      autoFocus={autoFocus}
      onSigningIn={onSigningIn}
      onError={(error) => {
        if (error instanceof ServerClientError && error.code === 'direct_sign_in_off') onOff(error);
      }}
    />
  );
}
