import { msg } from '@nb/i18n';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import type {
  AssignAdminCandidate,
  AssignProjectAdminResponse,
  ServerClient,
  ServerProjectSummary,
} from '../connect/client';
import {
  assignAdminConfirmText,
  describeAssignAdminError,
  formatCandidateOption,
  shouldRefreshOnAssignAdminError,
} from './assignProjectAdmin';
import './review.css';

export interface AssignProjectAdminDialogProps {
  client: ServerClient;
  project: ServerProjectSummary;
  onAssigned: (result: AssignProjectAdminResponse) => void;
  onClose: () => void;
  /** Called when the server says this project already has an admin or is unavailable. */
  onRefused?: () => void;
}

export function AssignProjectAdminDialog({
  client,
  project,
  onAssigned,
  onClose,
  onRefused,
}: AssignProjectAdminDialogProps) {
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<AssignAdminCandidate[]>([]);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onRefusedRef = useRef(onRefused);
  onRefusedRef.current = onRefused;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setAccounts([]);
    setSelectedUserId('');
    void client
      .listAssignAdminCandidates(project.id)
      .then((list) => {
        if (!cancelled) setAccounts(list);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(describeAssignAdminError(err));
        if (shouldRefreshOnAssignAdminError(err)) onRefusedRef.current?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, project.id]);

  const chosen = accounts.find((a) => a.id === selectedUserId) ?? null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedUserId) {
      setError(msg('Please choose a person to make admin.'));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const result = await client.assignProjectAdmin(project.id, selectedUserId);
      onAssigned(result);
    } catch (err) {
      setError(describeAssignAdminError(err));
      if (shouldRefreshOnAssignAdminError(err)) onRefused?.();
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <Dialog title={msg('Assign a project admin')} className="assign-admin-dialog" onClose={onClose}>
      <form className="review-form" onSubmit={handleSubmit}>
        <p className="connect-muted">{msg('Project: {name}', { name: project.name })}</p>
        {loading ? (
          <p className="connect-muted">{msg('Loading…')}</p>
        ) : accounts.length > 0 ? (
          <>
            <label className="connect-field">
              <span>{msg('Person')}</span>
              <select
                value={selectedUserId}
                disabled={submitting}
                onChange={(e) => setSelectedUserId(e.target.value)}
              >
                <option value="">{msg('Choose a person…')}</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {formatCandidateOption(account)}
                  </option>
                ))}
              </select>
            </label>
            <p className="connect-muted">{assignAdminConfirmText(project.name, chosen?.name ?? null)}</p>
          </>
        ) : !error ? (
          <p className="connect-muted">{msg('No active accounts are available to assign.')}</p>
        ) : null}

        {error && (
          <div className="connect-error" role="alert">
            {error}
          </div>
        )}

        <div className="connect-actions">
          {accounts.length > 0 && (
            <button type="submit" className="btn primary" disabled={submitting || !selectedUserId}>
              {submitting ? msg('Assigning…') : msg('Make admin')}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>
            {msg('Cancel')}
          </button>
        </div>
      </form>
    </Dialog>,
    document.body,
  );
}
