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
  canSubmitAssignAdmin,
  describeAssignAdminError,
  formatCandidateOption,
  shouldRefreshOnAssignAdminError,
} from './assignProjectAdmin';
import { sidesOffered } from './sides';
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
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onRefusedRef = useRef(onRefused);
  onRefusedRef.current = onRefused;
  const formRef = useRef<HTMLFormElement>(null);
  const selectRef = useRef<HTMLSelectElement>(null);

  // Move focus into the dialog on open, and restore it to the opener when it closes.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    formRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setRefused(false);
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
        if (shouldRefreshOnAssignAdminError(err)) {
          setRefused(true);
          onRefusedRef.current?.();
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, project.id]);

  // Once active accounts have loaded, move focus to the person selector.
  useEffect(() => {
    if (!loading && accounts.length > 0) {
      selectRef.current?.focus();
    }
  }, [loading, accounts.length]);

  const chosen = accounts.find((a) => a.id === selectedUserId) ?? null;
  const maySubmit = canSubmitAssignAdmin({ submitting, refused, selectedUserId });

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting || refused) return;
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
      if (shouldRefreshOnAssignAdminError(err)) {
        setRefused(true);
        onRefusedRef.current?.();
      }
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <Dialog
      title={msg('Assign a project admin')}
      className="assign-admin-dialog"
      closeDisabled={submitting}
      onClose={submitting ? () => {} : onClose}
    >
      <form ref={formRef} tabIndex={-1} className="review-form" onSubmit={handleSubmit}>
        <p className="connect-muted">{msg('Project: {name}', { name: project.name })}</p>
        {loading ? (
          <p className="connect-muted">{msg('Loading…')}</p>
        ) : accounts.length > 0 ? (
          <>
            <label className="connect-field">
              <span>{msg('Person')}</span>
              <select
                ref={selectRef}
                value={selectedUserId}
                disabled={submitting || refused}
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
            <p className="connect-muted">{assignAdminConfirmText(project.name, chosen?.name ?? null, sidesOffered())}</p>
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
            <button type="submit" className="btn primary" disabled={!maySubmit}>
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
