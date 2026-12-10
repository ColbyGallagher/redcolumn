import { msg } from '@nb/i18n';
import type { StatusDef } from '@nb/ops';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import { ServerClientError } from '../connect/client';
import {
  exportFormatLabel,
  formatExcludedSummary,
  formatIncludedSummary,
  formatUnconfirmedNotice,
  hasWithheldItems,
  sampleIssueLabel,
  type AudienceExportFormat,
} from './audienceExport';
import type { FetchLike } from './documentsApi';
import { registerStatusName } from './projectRegister';
import { previewProjectExport, type AudienceExportPreview } from './registerApi';
import { offlineGuardMessage } from './releaseWorkflow';
import './review.css';

export interface AudienceExportDialogProps {
  projectId: string;
  format: AudienceExportFormat;
  lanes: readonly { id: string; name: string }[];
  statuses: readonly StatusDef[];
  revisionId?: string | null;
  offline: boolean;
  fetchImpl: FetchLike;
  onClose: () => void;
  onConfirm: (audienceLaneId: string | null) => Promise<void> | void;
}

function describePreviewError(err: unknown): string {
  if (err instanceof ServerClientError) {
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.status === 403 || err.status === 404) return msg('Could not preview export for the selected audience.');
    return msg('Request failed ({code}).', { code: err.code });
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * Preview-first dialog for exporting a project register or annotated PDF limited to a chosen side.
 * Calls `POST /api/projects/:projectId/exports/preview` before enabling the Export button.
 */
export function AudienceExportDialog({
  projectId,
  format,
  lanes,
  statuses,
  revisionId = null,
  offline,
  fetchImpl,
  onClose,
  onConfirm,
}: AudienceExportDialogProps) {
  const [selectedLaneId, setSelectedLaneId] = useState<string>('');
  const [preview, setPreview] = useState<AudienceExportPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const reqSeq = useRef(0);
  const fetchImplRef = useRef(fetchImpl);
  fetchImplRef.current = fetchImpl;

  const offlineNotice = offlineGuardMessage(offline);
  const audienceLaneId = selectedLaneId || null;

  const loadPreview = useCallback(async () => {
    if (offline) {
      setPreview(null);
      return;
    }
    const seq = ++reqSeq.current;
    setLoading(true);
    setPreviewError(null);
    try {
      const next = await previewProjectExport(
        projectId,
        {
          audienceLaneId,
          ...(revisionId ? { revisionId } : {}),
        },
        fetchImplRef.current,
      );
      if (seq !== reqSeq.current) return;
      setPreview(next);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setPreview(null);
      setPreviewError(describePreviewError(err));
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [projectId, audienceLaneId, revisionId, offline]);

  useEffect(() => {
    void loadPreview();
    return () => {
      reqSeq.current += 1;
    };
  }, [loadPreview]);

  const handleConfirm = async () => {
    if (offline || loading || exporting || !preview) return;
    setExporting(true);
    try {
      await onConfirm(audienceLaneId);
      onClose();
    } finally {
      setExporting(false);
    }
  };

  const unconfirmedNotice = preview ? formatUnconfirmedNotice(preview.unconfirmedOpen) : null;
  const canExport = !offline && !loading && !exporting && preview !== null && previewError === null;

  return createPortal(
    <Dialog title={msg('Export preview')} className="wide audience-export-dialog" onClose={onClose}>
      <div className="release-dialog-body">
        {offlineNotice && (
          <div className="connect-error" role="alert">
            {offlineNotice}
          </div>
        )}

        <div className="release-dialog-controls">
          <label className="release-dialog-field">
            <span>{msg('Audience')}</span>
            <select
              aria-label={msg('Audience')}
              className="review-select"
              value={selectedLaneId}
              disabled={exporting}
              onChange={(e) => setSelectedLaneId(e.target.value)}
            >
              <option value="">{msg('My view')}</option>
              {lanes.map((lane) => (
                <option key={lane.id} value={lane.id}>
                  {lane.name}
                </option>
              ))}
            </select>
          </label>
          <div className="audience-export-format">
            <span className="connect-muted">{msg('Format')}</span>
            <span className="connect-pill">{exportFormatLabel(format)}</span>
          </div>
        </div>

        <p className="connect-muted audience-export-hint">
          {audienceLaneId
            ? msg(
                'Limited to items released to this side and visible to you. Unreleased drafts, internal replies, and internal status changes are withheld.',
              )
            : msg('Includes everything currently visible to you.')}
        </p>

        {previewError && (
          <div className="connect-error" role="alert">
            {previewError}
          </div>
        )}

        {loading && <p className="connect-muted">{msg('Calculating export preview…')}</p>}

        {preview && !loading && (
          <div className="audience-export-preview">
            <div className="audience-export-counts" role="status">
              <div className="audience-export-count-row">
                <span className="audience-export-count-label">{msg('Included')}</span>
                <span className="connect-pill release-pill-ready">{formatIncludedSummary(preview.included)}</span>
              </div>
              <div className="audience-export-count-row">
                <span className="audience-export-count-label">{msg('Withheld')}</span>
                <span
                  className={
                    hasWithheldItems(preview.excluded)
                      ? 'connect-pill audience-export-pill-withheld'
                      : 'connect-pill'
                  }
                >
                  {formatExcludedSummary(preview.excluded)}
                </span>
              </div>
            </div>

            {unconfirmedNotice && (
              <p className="connect-muted" role="note">
                {unconfirmedNotice}
              </p>
            )}

            {preview.sampleIssues.length > 0 ? (
              <div className="audience-export-samples">
                <h4>{msg('Sample included issues')}</h4>
                <div className="server-register-table-wrap">
                  <table className="server-register-table">
                    <thead>
                      <tr>
                        <th scope="col">{msg('#')}</th>
                        <th scope="col">{msg('Title')}</th>
                        <th scope="col">{msg('Status')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.sampleIssues.map((iss) => (
                        <tr key={iss.issueId}>
                          <td className="server-register-num">{sampleIssueLabel(iss)}</td>
                          <td>{iss.title || '—'}</td>
                          <td>
                            <span className="connect-pill">{registerStatusName(iss.statusId, statuses)}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <p className="connect-muted">{msg('No issues will be included in this export.')}</p>
            )}
          </div>
        )}

        <div className="release-dialog-footer">
          <button
            type="button"
            className="btn primary"
            disabled={!canExport}
            onClick={() => void handleConfirm()}
          >
            {exporting ? msg('Exporting…') : msg('Export')}
          </button>
          <button type="button" className="btn" disabled={exporting} onClick={onClose}>
            {msg('Cancel')}
          </button>
        </div>
      </div>
    </Dialog>,
    document.body,
  );
}
