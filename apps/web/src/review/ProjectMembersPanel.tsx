import { msg } from '@nb/i18n';
import { InviteNetworkWarning } from '../hosting/InviteNetworkWarning';
import { setOnlyThisComputer } from '../hosting/onlyThisComputer';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  ServerClientError,
  type PendingProjectInvite,
  type ProjectMember,
  type ProjectRole,
  type ServerClient,
  type ServerProjectSummary,
} from '../connect/client';
import { AccessChangeConfirmDialog } from './AccessChangeConfirmDialog';
import type { FetchLike } from './documentsApi';
import {
  needsAccessConfirmation,
  previewMemberAccess,
  type AccessChangePreview,
  type MemberChangeAction,
} from './accessPreview';
import { givesNoAddress, inviteLink, type HostedInvites } from './inviteLink';
import { getProcess } from './processApi';
import { onlyAuthorMayEditIn, projectRoleSummary, reviewerSetting, reviewersMayEditAnyIn, sidesIn, type ReviewerSetting } from './roleSummary';
import { showsSides, sidesOffered } from './sides';
import './review.css';

export interface ProjectMembersPanelProps {
  client: ServerClient;
  /** The signed-in person's `fetch`, asked for when a call is made: in the desktop app it goes to the chosen server. */
  getFetch: () => FetchLike;
  project: ServerProjectSummary;
  currentUserId: string;
  serverOrigin: string;
  /** Set for a server hosted on someone's computer: its invite links are for the desktop app. */
  hosted?: HostedInvites | null;
  onClose?: () => void;
  /** `message` explains why, unless the viewer left the project themselves. */
  onProjectAccessLost?: (message?: string) => void;
}

const noInviteLinkText = () =>
  msg('There is no invite link yet: the hosting computer gives no address that another computer could use. It may accept connections only from itself, or not be on a network.');

export function projectRoleLabel(role: ProjectRole): string {
  switch (role) {
    case 'project_admin':
      return msg('Admin');
    case 'reviewer':
      return msg('Reviewer');
    case 'viewer':
      return msg('Viewer');
  }
}

const CHOOSABLE_ROLES: readonly ProjectRole[] = ['project_admin', 'reviewer', 'viewer'];

function describeMemberError(err: unknown): string {
  if (err instanceof ServerClientError) {
    switch (err.code) {
      case 'last_admin':
        return msg('Cannot demote or remove the last active project admin.');
      case 'forbidden':
        return msg('Only project admins can manage members and invitations.');
      case 'invalid_email':
        return msg('Please enter a valid email address, or leave blank for a link-only invite.');
      case 'invalid_role':
        return msg('Please choose a valid project role.');
      case 'member_not_found':
        return msg('This member is no longer on the project.');
      case 'not_found':
        return msg('Project not found or you no longer have access.');
      case 'invite_already_accepted':
        return msg('This invitation has already been accepted.');
      case 'invite_not_found':
        return msg('This invitation is no longer pending.');
      default:
        return msg('Request failed ({code}).', { code: err.code });
    }
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

export function ProjectMembersPanel({
  client,
  getFetch,
  project,
  currentUserId,
  serverOrigin,
  hosted = null,
  onClose,
  onProjectAccessLost,
}: ProjectMembersPanelProps) {
  const roleGuideId = useId();
  const [loading, setLoading] = useState(true);
  const [callerRole, setCallerRole] = useState<ProjectRole>(project.role ?? 'viewer');
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [invites, setInvites] = useState<PendingProjectInvite[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [pendingChange, setPendingChange] = useState<{
    userId: string;
    action: MemberChangeAction;
    preview: AccessChangePreview;
  } | null>(null);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ProjectRole>('reviewer');
  const [inviting, setInviting] = useState(false);
  // The server keeps only a hash of the token, so this is the one copy of a new link. Nothing but
  // revoking that invitation clears it; mount the panel with `key={project.id}`.
  const [generatedLink, setGeneratedLink] = useState<{ inviteId: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busyInviteId, setBusyInviteId] = useState<string | null>(null);
  /** For a hosted server: whether an invite link could work at all. Null until it has been asked. */
  const [noAddress, setNoAddress] = useState<boolean | null>(hosted ? null : false);
  /** Raised when this computer is opened to others, to ask again. */
  const [asked, setAsked] = useState(0);
  const askAgain = useCallback(() => setAsked((n) => n + 1), []);
  // Asked once for each server, not each time the parent makes a new object.
  const hostedRef = useRef(hosted);
  useEffect(() => {
    hostedRef.current = hosted;
  });
  useEffect(() => {
    const now = hostedRef.current;
    if (!now) return setNoAddress(false);
    let live = true;
    void givesNoAddress(now).then((none) => live && setNoAddress(none));
    return () => {
      live = false;
    };
  }, [hosted?.storageKey, asked]);

  // Held in a ref so a parent passing a new callback on each render does not reload the panel.
  const accessLostRef = useRef(onProjectAccessLost);
  useEffect(() => {
    accessLostRef.current = onProjectAccessLost;
  });

  /** Fetches members and pending invitations, leaving what is on screen until they arrive. */
  const refreshMembers = useCallback(async () => {
    try {
      const data = await client.listProjectMembers(project.id);
      setCallerRole(data.role);
      setMembers(data.members);
      setInvites(data.invites);
    } catch (err) {
      if (err instanceof ServerClientError && err.status === 404) {
        accessLostRef.current?.(describeMemberError(err));
      }
      setError(describeMemberError(err));
    }
  }, [client, project.id]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setPendingChange(null);
    void refreshMembers().finally(() => setLoading(false));
  }, [refreshMembers]);

  const isAdmin = callerRole === 'project_admin';

  // The role guide says what this project lets a Reviewer do, so it reads the Process settings.
  const [setting, setSetting] = useState<ReviewerSetting>();
  const reviewersMayEditAny = reviewersMayEditAnyIn(setting, project.id);
  const onlyAuthor = onlyAuthorMayEditIn(setting, project.id);
  const sides = showsSides(sidesOffered(), sidesIn(setting, project.id));
  const fetchRef = useRef(getFetch);
  useEffect(() => {
    fetchRef.current = getFetch;
  });
  useEffect(() => {
    if (!isAdmin) return;
    let live = true;
    void getProcess(project.id, undefined, fetchRef.current())
      .then((view) => live && setSetting(reviewerSetting(project.id, view.settings)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [isAdmin, project.id]);

  const executeRoleChange = async (userId: string, nextRole: ProjectRole) => {
    setBusyUserId(userId);
    setError(null);
    try {
      const updated = await client.updateProjectMemberRole(project.id, userId, nextRole);
      setMembers((prev) => prev.map((m) => (m.userId === userId ? updated : m)));
      if (userId === currentUserId) {
        setCallerRole(updated.role);
      }
      setPendingChange(null);
      // A demotion also withdraws the invitations that member had made.
      await refreshMembers();
    } catch (err) {
      setPendingChange(null);
      setError(describeMemberError(err));
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRoleChange = async (userId: string, nextRole: ProjectRole) => {
    const current = members.find((m) => m.userId === userId);
    if (current && current.role === nextRole) return;
    setBusyUserId(userId);
    setError(null);
    try {
      const preview = await previewMemberAccess(project.id, userId, { action: 'update_role', role: nextRole }, getFetch());
      if (needsAccessConfirmation(preview)) {
        setPendingChange({ userId, action: { action: 'update_role', role: nextRole }, preview });
        setBusyUserId(null);
        return;
      }
    } catch (err) {
      setError(describeMemberError(err));
      setBusyUserId(null);
      return;
    }
    await executeRoleChange(userId, nextRole);
  };

  const executeRemove = async (userId: string) => {
    setBusyUserId(userId);
    setError(null);
    try {
      await client.removeProjectMember(project.id, userId);
      setPendingChange(null);
      if (userId === currentUserId) {
        accessLostRef.current?.();
        return;
      }
      setMembers((prev) => prev.filter((m) => m.userId !== userId));
      // Removal also withdraws pending invitations made by or sent to that member.
      await refreshMembers();
    } catch (err) {
      setPendingChange(null);
      setError(describeMemberError(err));
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRemove = async (userId: string) => {
    setBusyUserId(userId);
    setError(null);
    try {
      const preview = await previewMemberAccess(project.id, userId, { action: 'remove' }, getFetch());
      if (needsAccessConfirmation(preview)) {
        setPendingChange({ userId, action: { action: 'remove' }, preview });
        setBusyUserId(null);
        return;
      }
    } catch (err) {
      setError(describeMemberError(err));
      setBusyUserId(null);
      return;
    }
    await executeRemove(userId);
  };

  const handleCreateInvite = async (e: FormEvent) => {
    e.preventDefault();
    setInviting(true);
    setError(null);
    setCopied(false);
    try {
      const res = await client.createProjectInvite(project.id, {
        email: inviteEmail.trim() || null,
        role: inviteRole,
      });
      setInvites((prev) => [res.invite, ...prev]);
      // An invite needs the network: "only this computer for now" no longer holds.
      if (hosted) setOnlyThisComputer(false);
      const url = await inviteLink(res.inviteUrl, serverOrigin, hosted);
      setGeneratedLink(url ? { inviteId: res.invite.id, url } : null);
      // The invitation is made either way, and is listed below to be revoked.
      if (url) setInviteEmail('');
      else setError(noInviteLinkText());
    } catch (err) {
      setError(describeMemberError(err));
    } finally {
      setInviting(false);
    }
  };

  const handleRevoke = async (inviteId: string) => {
    setBusyInviteId(inviteId);
    setError(null);
    try {
      await client.revokeProjectInvite(project.id, inviteId);
      setInvites((prev) => prev.filter((i) => i.id !== inviteId));
      setGeneratedLink((link) => (link?.inviteId === inviteId ? null : link));
    } catch (err) {
      setError(describeMemberError(err));
      await refreshMembers();
    } finally {
      setBusyInviteId(null);
    }
  };

  const handleCopyLink = async () => {
    if (!generatedLink) return;
    try {
      await navigator.clipboard.writeText(generatedLink.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="review-panel" aria-label={msg('Project members')}>
      <div className="review-panel-header">
        <div>
          <h3>{project.name}</h3>
          {project.description && <p className="connect-muted">{project.description}</p>}
        </div>
        <div className="connect-actions">
          <span className="connect-pill">{projectRoleLabel(callerRole)}</span>
          {onClose && (
            <button type="button" className="btn" onClick={onClose}>
              {msg('Close')}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}

      {loading ? (
        <p className="connect-muted">{msg('Loading members…')}</p>
      ) : (
        <>
          <div className="review-subsection">
            <h4>{msg('Members ({count})', { count: String(members.length) })}</h4>
            {isAdmin && (
              <div className="review-role-guide">
                <dl>
                  {CHOOSABLE_ROLES.map((role) => (
                    <div key={role}>
                      <dt>{projectRoleLabel(role)}</dt>
                      <dd id={`${roleGuideId}-${role}`}>{projectRoleSummary(role, reviewersMayEditAny, onlyAuthor)}</dd>
                    </div>
                  ))}
                </dl>
                <p className="connect-muted">
                  {sides
                    ? msg("The project's Process settings decide who may close issues, who checks comments and which sides can send them. With more than one side, Admins may be unable to close.")
                    : msg("The project's Process settings decide who may close issues and who checks comments.")}
                </p>
              </div>
            )}
            <ul className="connect-list">
              {members.map((m) => (
                <li key={m.userId} className="connect-list-item">
                  <div>
                    <strong>
                      {m.name}
                      {m.userId === currentUserId ? ` (${msg('you')})` : ''}
                    </strong>
                    <span className="connect-item-meta">{m.email}</span>
                  </div>
                  <div className="review-member-controls">
                    {isAdmin ? (
                      <>
                        <select
                          className="review-select"
                          aria-label={msg('Role for {name}', { name: m.name })}
                          aria-describedby={`${roleGuideId}-${m.role}`}
                          value={m.role}
                          disabled={busyUserId === m.userId}
                          onChange={(e) => void handleRoleChange(m.userId, e.target.value as ProjectRole)}
                        >
                          <option value="project_admin">{msg('Admin')}</option>
                          <option value="reviewer">{msg('Reviewer')}</option>
                          <option value="viewer">{msg('Viewer')}</option>
                        </select>
                        <button
                          type="button"
                          className="btn"
                          disabled={busyUserId === m.userId}
                          onClick={() => void handleRemove(m.userId)}
                        >
                          {msg('Remove')}
                        </button>
                      </>
                    ) : (
                      <span className="connect-pill">{projectRoleLabel(m.role)}</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {isAdmin && (
            <div className="review-subsection">
              <h4>{msg('Invite member')}</h4>
              {hosted && <InviteNetworkWarning server={hosted.storageKey} onOpened={askAgain} />}
              {noAddress ? (
                <p className="connect-muted">{noInviteLinkText()}</p>
              ) : (
                <>
                  <form className="review-invite-form" onSubmit={handleCreateInvite}>
                    <label className="connect-field review-invite-email">
                      <span>{msg('Email (optional for link-only invite)')}</span>
                      <input
                        type="email"
                        placeholder={msg('reviewer@example.com')}
                        value={inviteEmail}
                        onChange={(e) => setInviteEmail(e.target.value)}
                      />
                    </label>
                    <label className="connect-field">
                      <span>{msg('Role')}</span>
                      <select
                        className="review-select"
                        value={inviteRole}
                        aria-describedby={`${roleGuideId}-${inviteRole}`}
                        onChange={(e) => setInviteRole(e.target.value as ProjectRole)}
                      >
                        <option value="project_admin">{msg('Admin')}</option>
                        <option value="reviewer">{msg('Reviewer')}</option>
                        <option value="viewer">{msg('Viewer')}</option>
                      </select>
                    </label>
                    <button type="submit" className="btn primary" disabled={inviting || noAddress === null}>
                      {inviting ? msg('Creating…') : msg('Create invite link')}
                    </button>
                  </form>
                  {/* The chosen role's description again, beside the choice; the select already reads it out. */}
                  <p className="connect-muted" aria-hidden="true">
                    {projectRoleSummary(inviteRole, reviewersMayEditAny, onlyAuthor)}
                  </p>
                </>
              )}

              {hosted && generatedLink && (
                <p className="connect-muted">
                  {msg('Send this link only to the person it is for. They need redcolumn installed and must be on the same network as the hosting computer.')}
                </p>
              )}

              {generatedLink && (
                <div className="review-invite-link-box">
                  <label className="connect-field review-invite-link-field">
                    <span>{msg('Shareable single-use invite link')}</span>
                    <input
                      type="text"
                      readOnly
                      value={generatedLink.url}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  </label>
                  <button type="button" className="btn" onClick={() => void handleCopyLink()}>
                    {copied ? msg('Copied') : msg('Copy link')}
                  </button>
                </div>
              )}
            </div>
          )}

          {isAdmin && invites.length > 0 && (
            <div className="review-subsection">
              <h4>{msg('Pending invitations ({count})', { count: String(invites.length) })}</h4>
              <ul className="connect-list">
                {invites.map((inv) => (
                  <li key={inv.id} className="connect-list-item">
                    <div>
                      <strong>{inv.email ?? msg('Link-only invitation')}</strong>
                      <span className="connect-item-meta">
                        {msg('Expires {date}', { date: new Date(inv.expiresAt).toLocaleDateString() })}
                      </span>
                    </div>
                    <div className="review-member-controls">
                      <span className="connect-pill">{projectRoleLabel(inv.role)}</span>
                      <button
                        type="button"
                        className="btn"
                        aria-label={msg('Revoke invitation for {name}', {
                          name: inv.email ?? msg('Link-only invitation'),
                        })}
                        disabled={busyInviteId === inv.id}
                        onClick={() => void handleRevoke(inv.id)}
                      >
                        {msg('Revoke')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {pendingChange && (
        <AccessChangeConfirmDialog
          sides={sides}
          preview={pendingChange.preview}
          busy={busyUserId === pendingChange.userId}
          onCancel={() => setPendingChange(null)}
          onConfirm={() => {
            if (pendingChange.action.action === 'remove') {
              void executeRemove(pendingChange.userId);
            } else {
              void executeRoleChange(pendingChange.userId, pendingChange.action.role);
            }
          }}
        />
      )}
    </section>
  );
}
