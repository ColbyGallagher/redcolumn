import { msg } from '@nb/i18n';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { desktop } from '../desktop/host';
import { projectRoleLabel } from '../review/ProjectMembersPanel';
import { serverWorkspace, type ServerWorkspace } from '../review/serverWorkspace';
import { settleDraftsBeforeSignOut } from '../review/signOutDrafts';
import { useServerWorkspace } from '../review/useServerWorkspace';
import { hostBridge } from '../hosting/bridge';
import { ForgotPassword } from './ForgotPassword';
import { AccountSecurityPanel } from './AccountSecurityPanel';
import { normalizeMfaCode } from './accountSecurity';
import { describeAuthError, describeNoAppSignIn, describeSignOutFailure } from './authErrors';
import { browserSignIn } from './desktopServer';
import { MfaRequiredError, ServerClientError, type InvitePreview } from './client';
import { clearInviteFromUrl, type ServerModeConfig } from './config';
import { signInMethod } from './directSignIn';
import { DirectSignInForm } from './DirectSignInForm';
import { MfaCodeField, type MfaCodeMode } from './MfaCodeField';
import { SignInForm } from './SignInForm';
import './connect.css';

export interface ConnectViewProps {
  config: ServerModeConfig;
  initialInviteToken?: string | null;
  workspace?: ServerWorkspace;
  onOpenLocal: () => void;
  onNewLocal: () => void;
  /** Someone has just signed in on this screen, so the Projects panel has their projects to show. */
  onSignedIn: () => void;
  /** Brings the Projects panel and the overview of projects to the front. */
  onShowProjects: () => void;
}

function serverHostLabel(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function ConnectView({
  config,
  initialInviteToken = null,
  workspace = serverWorkspace,
  onOpenLocal,
  onNewLocal,
  onSignedIn,
  onShowProjects,
}: ConnectViewProps) {
  const { client } = workspace;
  // A hosted server's computer by name, when it has given one: its own words, shown and nothing more.
  const hostLabel = useMemo(() => config.name ?? serverHostLabel(config.origin), [config.name, config.origin]);
  const { phase, user, signOutFailed } = useServerWorkspace(workspace);

  const [inviteToken, setInviteToken] = useState<string | null>(() =>
    initialInviteToken && !workspace.inviteFinished(initialInviteToken) ? initialInviteToken : null,
  );
  const [inviteLoading, setInviteLoading] = useState(false);
  const [invitePreview, setInvitePreview] = useState<InvitePreview | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  /** Set when someone opening a link invite says they already have an account. */
  const [existingAccount, setExistingAccount] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /** Set when signing in to accept an invitation needs the account's second step. */
  const [inviteChallenge, setInviteChallenge] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState('');
  const [inviteCodeMode, setInviteCodeMode] = useState<MfaCodeMode>('authenticator');
  const [showSecurity, setShowSecurity] = useState(false);
  /** The key of a server that turned out not to take a password here. */
  const [directOff, setDirectOff] = useState<string | null>(null);
  // What takes the form's place takes its focus too.
  const refusal = useRef<HTMLDivElement>(null);
  const showProjectsButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (directOff) refusal.current?.focus();
  }, [directOff]);

  // Check the current session each time this screen appears.
  useEffect(() => {
    void workspace.activate();
  }, [workspace]);

  // Held in a ref so a parent passing a new callback on each render does not report it again.
  const signedInRef = useRef(onSignedIn);
  useEffect(() => {
    signedInRef.current = onSignedIn;
  });
  /** A sign-in made on this screen, not yet reported. Coming back to the screen signed in is none. */
  const justSignedIn = useRef(false);
  const noteSignIn = () => {
    justSignedIn.current = true;
  };
  const showsProjects = !!user && !inviteToken;
  useEffect(() => {
    if (!showsProjects || !justSignedIn.current) return;
    justSignedIn.current = false;
    showProjectsButton.current?.focus();
    signedInRef.current();
  }, [showsProjects]);

  // Load invite preview whenever an invite token is active.
  useEffect(() => {
    if (!inviteToken) {
      setInvitePreview(null);
      setInviteError(null);
      return;
    }
    let live = true;
    setInviteLoading(true);
    setInviteError(null);
    setInvitePreview(null);
    void client
      .previewInvite(inviteToken)
      .then((preview) => {
        if (!live) return;
        setInvitePreview(preview);
        setEmail(preview.email ?? '');
        if (preview.name) setDisplayName(preview.name);
      })
      .catch((err) => {
        if (!live) return;
        setInviteError(describeAuthError(err));
      })
      .finally(() => {
        if (live) setInviteLoading(false);
      });
    return () => {
      live = false;
    };
  }, [client, inviteToken]);

  const dismissInvite = () => {
    if (inviteToken) workspace.finishInvite(inviteToken);
    setInviteToken(null);
    setInvitePreview(null);
    setInviteError(null);
    setFormError(null);
    setPassword('');
    setConfirmPassword('');
    setExistingAccount(false);
    setInviteChallenge(null);
    setInviteCode('');
    clearInviteFromUrl();
  };

  // A signed-out viewer with an account signs in here, keeping the invitation, then accepts it.
  const signInToAccept = !user && (existingAccount || invitePreview?.hasAccount === true);

  const switchInviteAccountMode = (signIn: boolean) => {
    setExistingAccount(signIn);
    setPassword('');
    setConfirmPassword('');
  };

  const handleAcceptInvite = async (e: FormEvent) => {
    e.preventDefault();
    if (!inviteToken || !invitePreview) return;
    setFormError(null);

    if (!user && !signInToAccept) {
      if (password.length < 8) {
        setFormError(msg('Password must be at least 8 characters long.'));
        return;
      }
      if (password !== confirmPassword) {
        setFormError(msg('Passwords do not match.'));
        return;
      }
    }

    setSubmitting(true);
    try {
      if (signInToAccept) {
        const signedIn = inviteChallenge
          ? await client.verifyMfa(inviteChallenge, normalizeMfaCode(inviteCode, inviteCodeMode))
          : await client.login(invitePreview.email ?? email.trim(), password);
        noteSignIn();
        workspace.signedIn(signedIn);
        setPassword('');
        setInviteChallenge(null);
        setInviteCode('');
        const acceptedUser = await client.acceptInvite(inviteToken);
        setConfirmPassword('');
        workspace.signedIn(acceptedUser);
        dismissInvite();
        return;
      }

      const acceptedUser = user
        ? await client.acceptInvite(inviteToken)
        : await client.acceptInvite(inviteToken, {
            email: invitePreview.email ? undefined : email.trim() || undefined,
            name: displayName.trim() || undefined,
            password,
          });
      setPassword('');
      setConfirmPassword('');
      // Someone already signed in has only accepted.
      if (!user) noteSignIn();
      workspace.signedIn(acceptedUser);
      dismissInvite();
    } catch (err) {
      if (err instanceof MfaRequiredError) {
        setPassword('');
        setInviteChallenge(err.challengeToken);
        return;
      }
      if (err instanceof ServerClientError && err.code === 'account_exists') {
        switchInviteAccountMode(true);
      }
      if (inviteChallenge && err instanceof ServerClientError && err.code === 'invalid_challenge') {
        setInviteChallenge(null);
        setInviteCode('');
      }
      setFormError(describeAuthError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    const on = workspace.storageKey;
    if (!(await settleDraftsBeforeSignOut(workspace))) return;
    setSubmitting(true);
    try {
      await workspace.signOut(on);
    } catch (err) {
      // A failure shows on the sign-in screen (`signOutFailed`), or leaves who is signed in as it was.
      console.warn('Could not sign out:', err);
    } finally {
      setSubmitting(false);
    }
  };

  if (phase === 'unknown' || phase === 'checking') {
    return (
      <div className="connect-screen">
        <div className="connect-card">
          <p className="connect-muted">{msg('Connecting to server…')}</p>
        </div>
      </div>
    );
  }

  // 1. Invite acceptance view
  if (inviteToken) {
    return (
      <div className="connect-screen">
        <div className="connect-card">
          <div className="connect-header">
            <span className="connect-badge">{hostLabel}</span>
            <h1>{msg('Accept invitation')}</h1>
          </div>

          {inviteLoading ? (
            <p className="connect-muted">{msg('Checking invitation…')}</p>
          ) : inviteError ? (
            <div className="connect-stack">
              <div className="connect-error" role="alert">
                {inviteError}
              </div>
              <div className="connect-actions">
                <button type="button" className="btn primary" onClick={dismissInvite}>
                  {msg('Continue to sign in')}
                </button>
                <button type="button" className="btn" onClick={onOpenLocal}>
                  {msg('Open a local file instead')}
                </button>
              </div>
            </div>
          ) : invitePreview ? (
            <form className="connect-form" onSubmit={handleAcceptInvite}>
              <div className="connect-invite-meta">
                {invitePreview.email && (
                  <p>
                    {msg('Invited email: {email}', { email: invitePreview.email })}
                  </p>
                )}
                {invitePreview.projectName && (
                  <p>
                    {msg('Project: {name}', { name: invitePreview.projectName })}
                  </p>
                )}
                {invitePreview.projectRole && (
                  <p>
                    {msg('Role: {role}', { role: projectRoleLabel(invitePreview.projectRole) })}
                  </p>
                )}
                {invitePreview.scopeName && (
                  <p>
                    {msg('Session: {name}', { name: invitePreview.scopeName })}
                  </p>
                )}
              </div>

              {user ? (
                <p className="connect-muted">
                  {msg('Signed in as {name} ({email}).', { name: user.name, email: user.email })}
                </p>
              ) : signInToAccept && inviteChallenge ? (
                <>
                  <p className="connect-muted">{msg('Two-factor authentication is on for this account.')}</p>
                  <MfaCodeField
                    mode={inviteCodeMode}
                    onModeChange={setInviteCodeMode}
                    value={inviteCode}
                    onChange={setInviteCode}
                  />
                </>
              ) : signInToAccept ? (
                <>
                  <p className="connect-muted">
                    {msg('Sign in with your existing password to accept this invitation.')}
                  </p>
                  {!invitePreview.email && (
                    <label className="connect-field">
                      <span>{msg('Email')}</span>
                      <input
                        type="email"
                        autoComplete="username"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="connect-field">
                    <span>{msg('Password')}</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                </>
              ) : (
                <>
                  {!invitePreview.email && (
                    <label className="connect-field">
                      <span>{msg('Email')}</span>
                      <input
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="connect-field">
                    <span>{msg('Display name')}</span>
                    <input
                      type="text"
                      autoComplete="name"
                      required
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                    />
                  </label>
                  <label className="connect-field">
                    <span>{msg('Password')}</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                  <label className="connect-field">
                    <span>{msg('Confirm password')}</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      minLength={8}
                      required
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                    />
                  </label>
                </>
              )}

              {!user && !invitePreview.email && (
                <button
                  type="button"
                  className="btn"
                  disabled={submitting}
                  onClick={() => {
                    setFormError(null);
                    switchInviteAccountMode(!existingAccount);
                  }}
                >
                  {existingAccount ? msg('Create a new account instead') : msg('I already have an account')}
                </button>
              )}

              {formError && (
                <div className="connect-error" role="alert">
                  {formError}
                </div>
              )}

              <div className="connect-actions">
                <button type="submit" className="btn primary" disabled={submitting}>
                  {submitting
                    ? msg('Accepting…')
                    : user || signInToAccept
                      ? msg('Accept invitation')
                      : msg('Create account & accept')}
                </button>
                <button type="button" className="btn" onClick={dismissInvite} disabled={submitting}>
                  {msg('Cancel')}
                </button>
              </div>
            </form>
          ) : null}

          <div className="connect-divider">
            <span>{msg('or')}</span>
          </div>
          <div className="connect-local-row">
            <button type="button" className="btn" onClick={onOpenLocal}>
              {msg('Open a local file instead')}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const desktopServers = desktop()?.servers;

  const handleDesktopSignIn = async () => {
    if (!desktopServers) return;
    setFormError(null);
    setSubmitting(true);
    try {
      // Named by its key, not `config.origin`: a hosted server may have left that address.
      const signedIn = await browserSignIn(workspace, desktopServers);
      if (!signedIn) return;
      noteSignIn();
      workspace.signedIn(signedIn);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : msg('Sign-in failed.'));
    } finally {
      setSubmitting(false);
    }
  };

  // 2. Sign-in view (when unauthenticated)
  if (!user) {
    const method = directOff === workspace.storageKey ? 'unsupported' : signInMethod(config, workspace.remoteServer);
    return (
      <div className="connect-screen">
        <div className="connect-card">
          <div className="connect-header">
            <span className="connect-badge">{hostLabel}</span>
            <h1>{msg('Sign in to redcolumn')}</h1>
            <p className="connect-muted">{msg('Sign in to access your server projects and review sessions.')}</p>
          </div>

          {signOutFailed && (
            <div className="connect-error" role="alert">
              {describeSignOutFailure()}
            </div>
          )}

          {desktopServers && method === 'form' ? (
            <DirectSignInForm
              key={workspace.storageKey}
              workspace={workspace}
              bridge={desktopServers}
              onSigningIn={noteSignIn}
              onOff={() => setDirectOff(workspace.storageKey)}
            />
          ) : desktopServers && method === 'unsupported' ? (
            <div ref={refusal} className="connect-error" role="alert" tabIndex={-1}>
              {describeNoAppSignIn()}
            </div>
          ) : desktopServers ? (
            <div className="connect-stack">
              {formError && (
                <div className="connect-error" role="alert">
                  {formError}
                </div>
              )}
              <button
                type="button"
                className="btn primary connect-submit"
                disabled={submitting}
                onClick={() => void handleDesktopSignIn()}
              >
                {submitting ? msg('Waiting for browser sign-in…') : msg('Sign in in browser')}
              </button>
            </div>
          ) : (
            (config.auth.local || (config.authProviders?.length ?? 0) > 0) && (
              <SignInForm
                workspace={workspace}
                authProviders={config.authProviders}
                localAuth={config.auth.local}
                onSigningIn={noteSignIn}
              />
            )
          )}

          {hostBridge() && config.auth.local && method !== 'unsupported' && <ForgotPassword key={`forgot:${workspace.storageKey}`} server={workspace.storageKey} />}

          <div className="connect-divider">
            <span>{msg('Local files')}</span>
          </div>
          <div className="connect-local-row">
            <button type="button" className="btn" onClick={onOpenLocal}>
              {msg('Open a local file instead')}
            </button>
            <button type="button" className="btn" onClick={onNewLocal}>
              {msg('New PDF…')}
            </button>
          </div>
          <p className="connect-drop-hint">{msg('Local PDFs open directly on this device with no account required.')}</p>
        </div>
      </div>
    );
  }

  // 3. Signed in: the Projects panel lists the projects, and opens them in this area.
  if (showSecurity) {
    return (
      <AccountSecurityPanel
        client={client}
        onClose={() => setShowSecurity(false)}
        onSignedOut={() => {
          setShowSecurity(false);
          void handleLogout();
        }}
      />
    );
  }

  return (
    <div className="connect-screen">
      <div className="connect-card">
        <div className="connect-header">
          <span className="connect-badge">{hostLabel}</span>
          <h1>{msg('Server workspace')}</h1>
          <p className="connect-muted">{msg('Signed in as {name} ({email})', { name: user.name, email: user.email })}</p>
        </div>

        <p className="connect-muted">
          {msg('Your projects are listed in the Projects panel at the side, which stays there while a document is open. Open one to see its documents.')}
        </p>
        <div className="connect-actions">
          <button ref={showProjectsButton} type="button" className="btn primary" onClick={onShowProjects}>
            {msg('Show projects')}
          </button>
          <button type="button" className="btn" onClick={() => setShowSecurity(true)}>
            {msg('Account security')}
          </button>
          <button type="button" className="btn" onClick={() => void handleLogout()} disabled={submitting}>
            {msg('Sign out')}
          </button>
        </div>

        <div className="connect-divider">
          <span>{msg('Local files')}</span>
        </div>
        <div className="connect-local-row">
          <button type="button" className="btn" onClick={onOpenLocal}>
            {msg('Open a local file')}
          </button>
          <button type="button" className="btn" onClick={onNewLocal}>
            {msg('New PDF…')}
          </button>
        </div>
        <p className="connect-drop-hint">{msg('or drop a PDF anywhere on this window')}</p>
      </div>
    </div>
  );
}
