import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '../components/sessions/SessionDialogs';
import { ServerClientError } from '../connect/client';
import type { FetchLike } from './documentsApi';
import {
  pollReleaseBatch,
  previewReleaseItems,
  startReleaseBatchRequest,
  type ReleaseBatchView,
  type ReleasePreviewResult,
  type WorkflowGateSummary,
  type WorkflowItemRef,
} from './releaseApi';
import {
  describeReleaseSuccess,
  previewItemName,
  previewNumberingNote,
} from './issueNumbering';
import {
  countBatchOutcomes,
  describeReleaseReason,
  formatPreviewSummary,
  generateBatchId,
  offlineGuardMessage,
} from './releaseWorkflow';
import './review.css';

export interface ReleasePreviewDialogProps {
  projectId: string;
  scopeId: string;
  gates: readonly WorkflowGateSummary[];
  lanes: readonly { id: string; name: string }[];
  items: readonly WorkflowItemRef[];
  offline: boolean;
  fetchImpl: FetchLike;
  onClose: () => void;
  onReleased: () => void;
}

function describeError(err: unknown): string {
  if (err instanceof ServerClientError) {
    if (err.status === 401) return msg('Your session has expired. Please sign in again.');
    if (err.status === 409 && err.code === 'batch_conflict') {
      return msg('This release batch conflicts with an earlier release request.');
    }
    return msg('Request failed ({code}).', { code: err.code });
  }
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * Dialog for previewing a bulk/single release through a chosen gate & target sides,
 * running the server release job, and safely retrying any failed items with the same batchId.
 */
export function ReleasePreviewDialog({
  projectId,
  scopeId,
  gates,
  lanes,
  items,
  offline,
  fetchImpl,
  onClose,
  onReleased,
}: ReleasePreviewDialogProps) {
  const [gateId, setGateId] = useState<string>(() => gates[0]?.id ?? '');
  const selectedGate = useMemo(() => gates.find((g) => g.id === gateId) ?? gates[0] ?? null, [gates, gateId]);
  const [targetLaneIds, setTargetLaneIds] = useState<string[]>(() => (gates[0] ? [...gates[0].toLaneIds] : []));
  const [preview, setPreview] = useState<ReleasePreviewResult | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [batchId, setBatchId] = useState<string>(() => generateBatchId());
  const [batch, setBatch] = useState<ReleaseBatchView | null>(null);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const previewReq = useRef(0);
  const pollControllerRef = useRef<AbortController | null>(null);

  const abortActiveRelease = useCallback(() => {
    pollControllerRef.current?.abort();
    pollControllerRef.current = null;
  }, []);

  useEffect(() => () => abortActiveRelease(), [abortActiveRelease]);

  const handleClose = useCallback(() => {
    abortActiveRelease();
    onClose();
  }, [abortActiveRelease, onClose]);

  const laneNameById = useMemo(() => new Map(lanes.map((l) => [l.id, l.name])), [lanes]);
  const offlineNotice = offlineGuardMessage(offline);

  const handleGateChange = (nextGateId: string) => {
    abortActiveRelease();
    setGateId(nextGateId);
    const nextGate = gates.find((g) => g.id === nextGateId);
    setTargetLaneIds(nextGate ? [...nextGate.toLaneIds] : []);
    setBatch(null);
    setBatchId(generateBatchId());
    setReleasing(false);
    setReleaseError(null);
  };

  const toggleTargetLane = (laneId: string) => {
    abortActiveRelease();
    setTargetLaneIds((prev) => {
      const next = prev.includes(laneId) ? prev.filter((id) => id !== laneId) : [...prev, laneId];
      return next;
    });
    setBatch(null);
    setBatchId(generateBatchId());
    setReleasing(false);
    setReleaseError(null);
  };

  const loadPreview = useCallback(async () => {
    if (!selectedGate || targetLaneIds.length === 0 || items.length === 0 || offline) {
      setPreview(null);
      return;
    }
    const seq = ++previewReq.current;
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const next = await previewReleaseItems(
        projectId,
        { scopeId, gateId: selectedGate.id, targetLaneIds, items },
        fetchImpl,
      );
      if (seq !== previewReq.current) return;
      setPreview(next);
    } catch (err) {
      if (seq !== previewReq.current) return;
      setPreview(null);
      setPreviewError(describeError(err));
    } finally {
      if (seq === previewReq.current) setLoadingPreview(false);
    }
  }, [projectId, scopeId, selectedGate, targetLaneIds, items, offline, fetchImpl]);

  useEffect(() => {
    void loadPreview();
    return () => {
      previewReq.current += 1;
    };
  }, [loadPreview]);

  const pollBatchToCompletion = async (activeBatchId: string, controller: AbortController) => {
    const finalBatch = await pollReleaseBatch(projectId, activeBatchId, {
      fetchImpl,
      signal: controller.signal,
      onUpdate: (update) => {
        if (!controller.signal.aborted) setBatch(update);
      },
    });
    if (controller.signal.aborted) return;
    setBatch(finalBatch);
    if (finalBatch.status === 'queued' || finalBatch.status === 'running') {
      setReleaseError(msg('Release is still running on the server. Check status to refresh.'));
    } else if (finalBatch.results.some((r) => r.ok)) {
      onReleased();
    }
  };

  const runRelease = async (retryFailed: boolean) => {
    if (!selectedGate || !preview || offline) return;
    abortActiveRelease();
    const controller = new AbortController();
    pollControllerRef.current = controller;
    setReleasing(true);
    setReleaseError(null);
    try {
      const payloadItems = preview.items.map((item) => ({
        kind: item.kind,
        id: item.id,
        ...(item.currentRev !== null ? { expectedRev: item.currentRev } : {}),
      }));
      const started = await startReleaseBatchRequest(
        projectId,
        {
          batchId,
          scopeId,
          gateId: selectedGate.id,
          targetLaneIds,
          items: payloadItems,
          ...(retryFailed ? { retryFailed: true } : {}),
        },
        fetchImpl,
      );
      if (controller.signal.aborted) return;
      setBatch(started);

      if (started.status === 'queued' || started.status === 'running') {
        await pollBatchToCompletion(batchId, controller);
      } else if (started.results.some((r) => r.ok)) {
        onReleased();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setReleaseError(describeError(err));
    } finally {
      if (pollControllerRef.current === controller) {
        pollControllerRef.current = null;
        setReleasing(false);
      }
    }
  };

  const resumePolling = async () => {
    if (!batch || offline) return;
    abortActiveRelease();
    const controller = new AbortController();
    pollControllerRef.current = controller;
    setReleasing(true);
    setReleaseError(null);
    try {
      await pollBatchToCompletion(batch.batchId, controller);
    } catch (err) {
      if (controller.signal.aborted) return;
      setReleaseError(describeError(err));
    } finally {
      if (pollControllerRef.current === controller) {
        pollControllerRef.current = null;
        setReleasing(false);
      }
    }
  };

  const outcomes = batch ? countBatchOutcomes(batch.results) : null;
  const canSubmitRelease =
    !offline &&
    !releasing &&
    !loadingPreview &&
    selectedGate !== null &&
    targetLaneIds.length > 0 &&
    preview !== null &&
    preview.summary.releasableCount > 0 &&
    batch === null;

  const canRetryFailed =
    !offline &&
    !releasing &&
    batch !== null &&
    (batch.status === 'failed' || (batch.status === 'completed' && (outcomes?.failed ?? 0) > 0));

  const canResumePolling =
    !offline &&
    !releasing &&
    batch !== null &&
    (batch.status === 'queued' || batch.status === 'running');

  return createPortal(
    <Dialog title={msg('Release items')} className="wide release-preview-dialog" onClose={handleClose}>
      <div className="release-dialog-body">
        {offlineNotice && (
          <div className="connect-error" role="alert">
            {offlineNotice}
          </div>
        )}

        {gates.length === 0 ? (
          <p className="connect-muted">{msg('No outgoing release routes are configured for your side.')}</p>
        ) : (
          <>
            <div className="release-dialog-controls">
              <label className="release-dialog-field">
                <span>{msg('Release route')}</span>
                <select
                  aria-label={msg('Release route')}
                  className="review-select"
                  value={selectedGate?.id ?? ''}
                  disabled={releasing}
                  onChange={(e) => handleGateChange(e.target.value)}
                >
                  {gates.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>

              {selectedGate && (
                <fieldset className="release-dialog-targets">
                  <legend>{msg('Target sides')}</legend>
                  <div className="release-dialog-target-list">
                    {selectedGate.toLaneIds.map((laneId) => (
                      <label key={laneId} className="server-register-check">
                        <input
                          type="checkbox"
                          checked={targetLaneIds.includes(laneId)}
                          disabled={releasing}
                          onChange={() => toggleTargetLane(laneId)}
                        />
                        <span>{laneNameById.get(laneId) ?? laneId}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </div>

            {previewError && (
              <div className="connect-error" role="alert">
                {previewError}
              </div>
            )}
            {releaseError && (
              <div className="connect-error" role="alert">
                {releaseError}
              </div>
            )}

            {loadingPreview && <p className="connect-muted">{msg('Checking release eligibility…')}</p>}

            {preview && !batch && (
              <div className="release-dialog-preview">
                <div className="release-dialog-summary" role="status">
                  <span className="connect-pill">{formatPreviewSummary(preview)}</span>
                  {preview.gate.requiresCheck && (
                    <span className="connect-pill">{msg('Requires check approval')}</span>
                  )}
                </div>
                <div className="server-register-table-wrap">
                  <table className="server-register-table">
                    <thead>
                      <tr>
                        <th scope="col">{msg('Item')}</th>
                        <th scope="col">{msg('Rev')}</th>
                        <th scope="col">{msg('Status')}</th>
                        <th scope="col">{msg('Details')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.items.map((item) => (
                        <tr key={`${item.kind}:${item.id}`}>
                          <td>{previewItemName(item)}</td>
                          <td>{item.currentRev !== null ? msg('v{rev}', { rev: item.currentRev }) : '—'}</td>
                          <td>
                            <span
                              className={
                                item.canRelease
                                  ? 'connect-pill release-pill-ready'
                                  : 'connect-pill release-pill-blocked'
                              }
                            >
                              {item.canRelease ? msg('Ready') : msg('Blocked')}
                            </span>
                          </td>
                          <td>
                            {item.canRelease
                              ? item.alreadyReleasedTo.length > 0
                                ? msg('Already released to {lanes}', {
                                    lanes: item.alreadyReleasedTo
                                      .map((id) => laneNameById.get(id) ?? id)
                                      .join(', '),
                                  })
                                : msg('Will release')
                              : describeReleaseReason(item.reason, item.detail)}
                            {item.canRelease && previewNumberingNote(item) && (
                              <span className="connect-muted"> · {previewNumberingNote(item)}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {batch && (
              <div className="release-dialog-results">
                <div className="release-dialog-summary" role="status">
                  {batch.status === 'queued' || batch.status === 'running' ? (
                    <span className="connect-pill">
                      {releasing ? msg('Releasing…') : msg('Release still in progress')}
                    </span>
                  ) : (
                    <>
                      <span className="connect-pill release-pill-ready">
                        {msg('{count} released', { count: outcomes?.succeeded ?? 0 })}
                      </span>
                      {(outcomes?.failed ?? 0) > 0 && (
                        <span className="connect-pill release-pill-blocked">
                          {msg('{count} failed', { count: outcomes?.failed ?? 0 })}
                        </span>
                      )}
                    </>
                  )}
                </div>
                {batch.results.length > 0 && (
                  <div className="server-register-table-wrap">
                    <table className="server-register-table">
                      <thead>
                        <tr>
                          <th scope="col">{msg('Item')}</th>
                          <th scope="col">{msg('Result')}</th>
                          <th scope="col">{msg('Details')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {batch.results.map((res) => {
                          const previewItem = preview?.items.find((p) => p.kind === res.kind && p.id === res.id);
                          return (
                            <tr key={`${res.kind}:${res.id}`}>
                              <td>{previewItem ? previewItemName(previewItem) : res.id}</td>
                              <td>
                                <span
                                  className={
                                    res.ok ? 'connect-pill release-pill-ready' : 'connect-pill release-pill-blocked'
                                  }
                                >
                                  {res.ok ? msg('Released') : msg('Failed')}
                                </span>
                              </td>
                              <td>
                                {res.ok ? describeReleaseSuccess(res) : describeReleaseReason(res.error, res.detail)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        <div className="release-dialog-footer">
          {canResumePolling && (
            <button
              type="button"
              className="btn primary"
              disabled={releasing || offline}
              onClick={() => void resumePolling()}
            >
              {msg('Check status')}
            </button>
          )}
          {canRetryFailed && (
            <button
              type="button"
              className="btn"
              disabled={releasing || offline}
              onClick={() => void runRelease(true)}
            >
              {releasing ? msg('Retrying…') : msg('Retry failed items')}
            </button>
          )}
          {batch === null && (
            <button
              type="button"
              className="btn primary"
              disabled={!canSubmitRelease}
              onClick={() => void runRelease(false)}
            >
              {releasing ? msg('Releasing…') : msg('Release')}
            </button>
          )}
          <button type="button" className="btn" onClick={handleClose}>
            {batch ? msg('Done') : msg('Cancel')}
          </button>
        </div>
      </div>
    </Dialog>,
    document.body,
  );
}
