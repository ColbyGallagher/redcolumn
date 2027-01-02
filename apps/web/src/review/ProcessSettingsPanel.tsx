import { msg } from '@nb/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ServerClientError } from '../connect/client';
import type { Outcome } from '../connect/attempt';
import { Retry, useUnreachedTry } from '../connect/Retry';
import { outcomeOf } from './tryServer';
import { isUnreachable, serverWorkspace } from './serverWorkspace';
import { useServerName } from './useUnreachableText';
import { AccessChangeConfirmDialog } from './AccessChangeConfirmDialog';
import { UnsavedProcessGuard } from './UnsavedProcessGuard';
import type { FetchLike } from './documentsApi';
import { needsAccessConfirmation, previewProcessAccess, type AccessChangePreview } from './accessPreview';
import {
  ProcessSaveError,
  getProcess,
  saveProcess,
  validateProcess,
  viewProcessAs,
  type CloserRule,
  type Perspective,
  type ProcessIssue,
  type ProcessPresetId,
  type ProcessReport,
  type ProcessSettings,
  type ProcessView,
  type RouteItemKind,
  type ViewAsPreview,
} from './processApi';
import {
  COMMENT_LIFECYCLE_HELP_ANCHOR,
  COMMENT_LIFECYCLE_HELP_HASH,
  ITEM_KINDS,
  MAX_SIDES,
  POWER_KEYS,
  PRESET_IDS,
  addRoute,
  addSide,
  blocksSaving,
  closerRuleLabel,
  detectPreset,
  draftVisibilityLabel,
  draftVisibilityOf,
  hasCloser,
  isFullyOpenRules,
  issueText,
  itemKindLabel,
  movePerson,
  openUpProjectRules,
  partyVisibilityLabel,
  personSideMembership,
  powerLabel,
  powerOn,
  presetLabel,
  presetSummary,
  removeRoute,
  removeSide,
  renameSide,
  routeTitle,
  sameSettings,
  saveFailureText,
  setAdminOrReviewerCloser,
  setCheckerPower,
  setCloser,
  setCloserNotResponder,
  setDefaultDraftVisibility,
  setFlag,
  setReviewersMayEditAny,
  setOnlyAuthorMayEdit,
  setRouteChecker,
  setRouteKind,
  setRouteRequiresCheck,
  setSideDraftVisibility,
  setSidePartyVisibility,
  sideName,
  sideNames,
  sideOfPerson,
  sidePartyVisibilityMode,
} from './processSettings';
import { offeredPresets, showsSides, sidesOffered } from './sides';
import './review.css';

export interface ProcessSettingsPanelProps {
  projectId: string;
  /** A session's own process, when it is a session's that is shown; the project's review otherwise. */
  scopeId?: string;
  /** The signed-in person's `fetch`, asked for when a call is made: in the desktop app it goes to the chosen server. */
  getFetch: () => FetchLike;
  /** Opens the in-project Help tab at the named heading anchor. */
  onOpenHelp?: (anchor: string) => void;
}

const PLAIN_CLOSERS: readonly CloserRule[] = [
  { kind: 'author' },
  { kind: 'assignee' },
  { kind: 'role', role: 'project_admin' },
  { kind: 'role', role: 'reviewer' },
];

/** Why a read or a save did not go through, in words. */
function failureText(err: unknown, settings?: ProcessSettings): string {
  if (err instanceof ProcessSaveError) return saveFailureText(err.code, settings ? sideNames(settings, err.laneIds) : []);
  if (err instanceof ServerClientError) return saveFailureText(err.code);
  return msg('Could not reach the server. Check your connection and try again.');
}

/**
 * The review process of a project in plain words: who is on which side, what may pass between the
 * sides and under what check, and who may close a comment. Only a project admin can change it; anyone on
 * the project can read it. What is changed here is kept as a draft until it is saved, and the
 * server checks every draft as it is edited, so a problem shows before it can be saved.
 */
export function ProcessSettingsPanel({ projectId, scopeId, getFetch, onOpenHelp }: ProcessSettingsPanelProps) {
  const serverName = useServerName(serverWorkspace);
  const fetchRef = useRef(getFetch);
  fetchRef.current = getFetch;
  const [view, setView] = useState<ProcessView | null>(null);
  const [draft, setDraft] = useState<ProcessSettings | null>(null);
  const [report, setReport] = useState<ProcessReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const unreached = useUnreachedTry(`process:${projectId}`);
  const [saveError, setSaveError] = useState<{ text: string; stale: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    preview: AccessChangePreview;
    settings: ProcessSettings;
    version: string;
  } | null>(null);
  const newIds = useRef(0);
  const checkSeq = useRef(0);

  const nextId = useCallback((kind: 'side' | 'route') => {
    newIds.current += 1;
    return `new-${kind}-${newIds.current}`;
  }, []);

  const load = useCallback(async (): Promise<Outcome> => {
    try {
      const next = await getProcess(projectId, scopeId, fetchRef.current());
      setLoadError(null);
      setView(next);
      setDraft(next.settings);
      setReport(next.validation);
      setSaveError(null);
      return 'connected';
    } catch (err) {
      setLoadError(failureText(err));
      return outcomeOf(err);
    }
  }, [projectId, scopeId]);

  useEffect(() => {
    setView(null);
    setDraft(null);
    setSaved(false);
    setPendingConfirm(null);
    setLoadError(null);
    void load();
  }, [load]);

  const canEdit = !!view?.canEdit;
  const changed = !!view && !!draft && !sameSettings(draft, view.settings);

  // Every change is checked by the server while it is made, so a problem shows before saving.
  useEffect(() => {
    if (!view || !draft || !canEdit) return;
    if (!changed) {
      setReport(view.validation);
      return;
    }
    const seq = (checkSeq.current += 1);
    setChecking(true);
    const timer = setTimeout(() => {
      validateProcess(projectId, { settings: draft }, scopeId, fetchRef.current())
        .then((result) => {
          if (seq === checkSeq.current) setReport({ ok: result.ok, issues: result.issues });
        })
        .catch(() => {
          if (seq === checkSeq.current) setReport(null);
        })
        .finally(() => {
          if (seq === checkSeq.current) setChecking(false);
        });
    }, 350);
    return () => clearTimeout(timer);
  }, [draft, view, canEdit, changed, projectId, scopeId]);

  const nameOf = useMemo(() => {
    const names = new Map<string, string>();
    for (const side of view?.settings.lanes ?? []) names.set(side.id, side.name);
    for (const route of view?.settings.gates ?? []) names.set(route.id, route.name);
    for (const side of draft?.lanes ?? []) names.set(side.id, side.name);
    for (const route of draft?.gates ?? []) names.set(route.id, route.name);
    for (const person of view?.directory.people ?? []) names.set(person.userId, person.name);
    return (id: string | undefined) => (id ? (names.get(id) ?? null) : null);
  }, [draft, view]);

  if (loadError) {
    return (
      <div className="connect-error" role="alert">
        {!unreached && loadError}{' '}
        <Retry attemptKey={`process:${projectId}`} server={serverName} label={msg('Try again')} className="link" work={load} />
      </div>
    );
  }
  if (!view || !draft) return <p className="connect-muted">{msg('Loading the review process…')}</p>;

  const edit = (change: (s: ProcessSettings) => ProcessSettings) => {
    setSaved(false);
    setDraft((current) => (current ? change(current) : current));
  };

  const choosePreset = async (preset: ProcessPresetId) => {
    setSaveError(null);
    setSaved(false);
    try {
      const made = await validateProcess(projectId, { preset }, scopeId, fetchRef.current());
      setDraft(made.settings);
      setReport({ ok: made.ok, issues: made.issues });
    } catch (err) {
      setSaveError({ text: failureText(err, view.settings), stale: false });
    }
  };

  const executeSave = async (settingsToSave: ProcessSettings, versionToSave: string) => {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveProcess(projectId, settingsToSave, versionToSave, scopeId, fetchRef.current());
      setView(next);
      setDraft(next.settings);
      setReport(next.validation);
      setSaved(true);
      setPendingConfirm(null);
    } catch (err) {
      if (err instanceof ProcessSaveError && err.code === 'invalid_process') {
        setReport({ ok: false, issues: err.issues });
      }
      const code = err instanceof ProcessSaveError || err instanceof ServerClientError ? err.code : '';
      setSaveError({ text: failureText(err, view.settings), stale: code === 'stale_settings' });
      setPendingConfirm(null);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const preview = await previewProcessAccess(projectId, { settings: draft }, scopeId, fetchRef.current());
      if (needsAccessConfirmation(preview)) {
        setPendingConfirm({ preview, settings: draft, version: view.version });
        setSaving(false);
        return;
      }
    } catch (err) {
      setSaveError({ text: failureText(err, view.settings), stale: false });
      setSaving(false);
      return;
    }
    await executeSave(draft, view.version);
  };

  const problems = report?.issues ?? [];
  const errors = problems.filter((i) => i.severity === 'error');
  const warnings = problems.filter((i) => i.severity === 'warning');
  const blocked = blocksSaving(report);
  const people = view.directory.people.filter((p) => p.state === 'active');
  const detectedPreset: ProcessPresetId | 'custom' = detectPreset(draft, people);
  const openProcess = detectedPreset === 'one_side';
  // By what is saved as much as by the draft, so that removing a side does not hide the rest before saving.
  const offered = sidesOffered();
  const sides = showsSides(offered, Math.max(draft.lanes.length, view.settings.lanes.length));
  const savedPreset = detectPreset(view.settings, people);
  const presets = offeredPresets(PRESET_IDS, savedPreset, offered);
  const oneTeam = draft.lanes[0];
  const withoutAccess = sides ? [] : people.filter((p) => !sideOfPerson(draft, p));
  const helpHref = `${import.meta.env.BASE_URL}${COMMENT_LIFECYCLE_HELP_HASH}`;

  return (
    <div className="process-panel">
      <UnsavedProcessGuard changed={canEdit && changed} refused={blocked ? errors.map((i) => issueText(i, nameOf, sides)).join(' ') : null} busy={saving || !!pendingConfirm} save={() => void save()} />
      {view.insideReview && <p className="connect-muted">{msg('This session sits inside a review. It can narrow the review’s process but never widen it.')}</p>}
      {!canEdit && <p className="connect-muted">{msg('Only project admins can change the review process. You can see how it is set up.')}</p>}

      <fieldset className="process-fieldset" disabled={!canEdit || saving}>
        <section className="process-section" aria-labelledby="process-preset-heading">
          <div className="process-section-head">
            <h3 id="process-preset-heading">{msg('How is this project reviewed?')}</h3>
            {onOpenHelp ? (
              <button type="button" className="link process-help-link" onClick={() => onOpenHelp(COMMENT_LIFECYCLE_HELP_ANCHOR)}>
                {msg('How this works')}
              </button>
            ) : (
              <a className="link process-help-link" href={helpHref} target="_blank" rel="noopener">
                {msg('How this works')}
              </a>
            )}
          </div>
          <div className="process-presets" role="radiogroup" aria-labelledby="process-preset-heading">
            {presets.map((preset) => (
              <label key={preset} className={detectedPreset === preset ? 'process-preset is-active' : 'process-preset'}>
                <input type="radio" name="process-preset" checked={detectedPreset === preset} onChange={() => (!offered && preset === savedPreset && preset !== 'one_side' ? setDraft(view.settings) : void choosePreset(preset))} />
                <span className="process-preset-title">{presetLabel(preset)}</span>
                <span className="connect-muted">{presetSummary(preset, sides)}</span>
              </label>
            ))}
          </div>
          {detectedPreset === 'custom' && (
            <p className="connect-muted">
              {presets.length > 1 ? msg('Your changes no longer match one of the three starting points.') : msg('Your changes no longer match the starting point.')}
            </p>
          )}
        </section>

        {!openProcess && !sides && oneTeam && (
          <section className="process-section" aria-labelledby="process-drafts-heading">
            <h3 id="process-drafts-heading">{msg('Drafts')}</h3>
            <label className="connect-field">
              <span>{msg('Drafts are')}</span>
              <select
                className="review-select"
                value={draftVisibilityOf(draft, oneTeam)}
                onChange={(e) => {
                  const next = e.target.value === 'lane' ? 'lane' : 'private';
                  edit((s) => setDefaultDraftVisibility(setSideDraftVisibility(s, oneTeam.id, next), next));
                }}
              >
                <option value="private">{draftVisibilityLabel('private')}</option>
                <option value="lane">{msg('Shared with everyone on the project')}</option>
              </select>
            </label>
            {withoutAccess.length > 0 && (
              <ul className="process-list">
                {withoutAccess.map((person) => (
                  <li key={person.userId} className="process-person">
                    <span>
                      <strong>{person.name}</strong> <span className="connect-muted">{person.email}</span>
                    </span>
                    <button type="button" className="btn" onClick={() => edit((s) => movePerson(s, person.userId, oneTeam.id))}>
                      {msg('Give access')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {!openProcess && sides && (
          <>
            <section className="process-section" aria-labelledby="process-sides-heading">
          <h3 id="process-sides-heading">{msg('Sides')}</h3>
          <p className="connect-muted">{msg('A side is a group of people who see each other’s drafts. Nobody sees another side’s drafts.')}</p>
          <ul className="process-list">
            {draft.lanes.map((side) => (
              <li key={side.id} className="process-card">
                <label className="connect-field">
                  <span>{msg('Name')}</span>
                  <input type="text" value={side.name} maxLength={120} onChange={(e) => edit((s) => renameSide(s, side.id, e.target.value))} />
                </label>
                <label className="connect-field">
                  <span>{msg('Drafts on this side are')}</span>
                  <select
                    className="review-select"
                    value={draftVisibilityOf(draft, side)}
                    onChange={(e) => edit((s) => setSideDraftVisibility(s, side.id, e.target.value === 'lane' ? 'lane' : 'private'))}
                  >
                    <option value="private">{draftVisibilityLabel('private')}</option>
                    <option value="lane">{draftVisibilityLabel('lane')}</option>
                  </select>
                </label>
                {draft.lanes.length > 1 && (
                  <button type="button" className="btn" onClick={() => edit((s) => removeSide(s, side.id))}>
                    {msg('Remove {name}', { name: side.name })}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {offered && (
            <div>
              <button
                type="button"
                className="btn"
                disabled={draft.lanes.length >= MAX_SIDES}
                onClick={() => edit((s) => addSide(s, nextId('side'), msg('New side')))}
              >
                {msg('Add a side')}
              </button>
            </div>
          )}

          {people.length > 0 && (
            <>
              <h4>{msg('People')}</h4>
              <ul className="process-list">
                {people.map((person) => {
                  const membership = personSideMembership(draft, person);
                  const inherited = membership.source === 'party' || membership.source === 'group';
                  return (
                    <li key={person.userId} className="process-person">
                      <span>
                        <strong>{person.name}</strong> <span className="connect-muted">{person.email}</span>
                        {membership.source === 'party' && (
                          <span className="connect-muted"> {msg('On this side through their firm')}</span>
                        )}
                        {membership.source === 'group' && (
                          <span className="connect-muted"> {msg('On this side through a group')}</span>
                        )}
                      </span>
                      <select
                        className="review-select"
                        aria-label={msg('Side for {name}', { name: person.name })}
                        disabled={inherited}
                        value={membership.side?.id ?? ''}
                        onChange={(e) => edit((s) => movePerson(s, person.userId, e.target.value || null))}
                      >
                        <option value="">{msg('Not on a side')}</option>
                        {draft.lanes.map((side) => (
                          <option key={side.id} value={side.id}>
                            {side.name}
                          </option>
                        ))}
                      </select>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>

        <section className="process-section" aria-labelledby="process-routes-heading">
          <h3 id="process-routes-heading">{msg('Routes between sides')}</h3>
          <p className="connect-muted">{msg('Things only leave a side along a route. Choose what may pass along each one, and whether it is checked first.')}</p>
          {draft.gates.length === 0 ? (
            <p className="connect-muted">{msg('There are no routes. With one side, nothing needs to cross.')}</p>
          ) : (
            <ul className="process-list">
              {draft.gates.map((route) => (
                <li key={route.id} className="process-card">
                  <strong>{routeTitle(draft, route)}</strong>
                  <div className="process-checks" role="group" aria-label={msg('What passes along {route}', { route: routeTitle(draft, route) })}>
                    {ITEM_KINDS.map((kind: RouteItemKind) => (
                      <label key={kind} className="process-check">
                        <input type="checkbox" checked={route.itemKinds.includes(kind)} onChange={(e) => edit((s) => setRouteKind(s, route.id, kind, e.target.checked))} />
                        <span>{itemKindLabel(kind)}</span>
                      </label>
                    ))}
                  </div>
                  <label className="process-check">
                    <input type="checkbox" checked={route.requiresCheck} onChange={(e) => edit((s) => setRouteRequiresCheck(s, route.id, e.target.checked))} />
                    <span>{msg('Checking required before anything leaves')}</span>
                  </label>
                  <button type="button" className="btn" onClick={() => edit((s) => removeRoute(s, route.id))}>
                    {msg('Remove this route')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {draft.lanes.length > 1 && <NewRoute settings={draft} onAdd={(from, to) => edit((s) => addRoute(s, nextId('route'), from, to))} />}
        </section>
          </>
        )}

        <section className="process-section" aria-labelledby="process-closing-heading">
          <h3 id="process-closing-heading">{msg('Who can close a comment?')}</h3>
          {openProcess && !isFullyOpenRules(draft) && (
            <div className="process-closer-hint" role="status">
              <span>{msg('Closing or changing other people’s comments is currently limited on this project. Viewers still cannot change or close anything.')}</span>
              {canEdit && (
                <button type="button" className="btn small" onClick={() => edit(openUpProjectRules)}>
                  {msg('Let every reviewer close and edit comments')}
                </button>
              )}
            </div>
          )}
          <div className="process-checks" role="group" aria-labelledby="process-closing-heading">
            {openProcess ? (
              <>
                <label className="process-check">
                  <input
                    type="checkbox"
                    checked={hasCloser(draft, { kind: 'role', role: 'reviewer' })}
                    onChange={(e) => edit((s) => setAdminOrReviewerCloser(s, e.target.checked))}
                  />
                  <span>{msg('Any admin or reviewer')}</span>
                </label>
                <label className="process-check">
                  <input
                    type="checkbox"
                    checked={hasCloser(draft, { kind: 'role', role: 'project_admin' })}
                    onChange={(e) => edit((s) => setCloser(s, { kind: 'role', role: 'project_admin' }, e.target.checked))}
                  />
                  <span>{closerRuleLabel({ kind: 'role', role: 'project_admin' }, draft)}</span>
                </label>
                <label className="process-check">
                  <input
                    type="checkbox"
                    checked={hasCloser(draft, { kind: 'author' })}
                    onChange={(e) => edit((s) => setCloser(s, { kind: 'author' }, e.target.checked))}
                  />
                  <span>{closerRuleLabel({ kind: 'author' }, draft)}</span>
                </label>
                <label className="process-check">
                  <input
                    type="checkbox"
                    checked={hasCloser(draft, { kind: 'assignee' })}
                    onChange={(e) => edit((s) => setCloser(s, { kind: 'assignee' }, e.target.checked))}
                  />
                  <span>{closerRuleLabel({ kind: 'assignee' }, draft)}</span>
                </label>
              </>
            ) : (
              <>
                {PLAIN_CLOSERS.map((closer) => (
                  <label key={closer.kind === 'role' ? closer.role : closer.kind} className="process-check">
                    <input type="checkbox" checked={hasCloser(draft, closer)} onChange={(e) => edit((s) => setCloser(s, closer, e.target.checked))} />
                    <span>{closerRuleLabel(closer, draft)}</span>
                  </label>
                ))}
                {draft.lanes
                  // With no sides to show, a rule naming the one there is appears only where it is already set.
                  .filter((side) => sides || hasCloser(view.settings, { kind: 'lane', id: side.id }))
                  .map((side) => (
                    <label key={side.id} className="process-check">
                      <input
                        type="checkbox"
                        checked={hasCloser(draft, { kind: 'lane', id: side.id })}
                        onChange={(e) => edit((s) => setCloser(s, { kind: 'lane', id: side.id }, e.target.checked))}
                      />
                      <span>{sides ? closerRuleLabel({ kind: 'lane', id: side.id }, draft) : msg('Anyone on the project')}</span>
                    </label>
                  ))}
              </>
            )}
          </div>
          <label className="process-check">
            <input type="checkbox" checked={draft.closing.closerNotResponder === true} onChange={(e) => edit((s) => setCloserNotResponder(s, e.target.checked))} />
            <span>{msg('Someone who replied to a comment cannot close it')}</span>
          </label>
          {openProcess && (
            <label className="process-check">
              <input type="checkbox" checked={draft.tickClosesIssue} onChange={(e) => edit((s) => setFlag(s, 'tickClosesIssue', e.target.checked))} />
              <span>{msg('Ticking a comment off closes it')}</span>
            </label>
          )}
        </section>

        {draft.lanes.length === 1 && (
          <section className="process-section" aria-labelledby="process-edit-others-heading">
            <h3 id="process-edit-others-heading">{msg('Who can change other people’s comments?')}</h3>
            <p className="connect-muted">{msg('Applies to changing wording, moving markups, and deleting comments or replies. Viewers are always read-only.')}</p>
            <div className="process-checks" role="radiogroup" aria-labelledby="process-edit-others-heading">
              <label className="process-check">
                <input
                  type="radio"
                  name="process-edit-others"
                  checked={draft.reviewersMayEditAny === true}
                  onChange={() => edit((s) => setReviewersMayEditAny(s, true))}
                />
                <span>{msg('Anyone who can comment')}</span>
              </label>
              <label className="process-check">
                <input
                  type="radio"
                  name="process-edit-others"
                  checked={draft.reviewersMayEditAny !== true && draft.onlyAuthorMayEdit !== true}
                  onChange={() => edit((s) => setReviewersMayEditAny(s, false))}
                />
                <span>{msg('Only project admins')}</span>
              </label>
              <label className="process-check">
                <input
                  type="radio"
                  name="process-edit-others"
                  checked={draft.onlyAuthorMayEdit === true}
                  onChange={() => edit(setOnlyAuthorMayEdit)}
                />
                <span>{msg('Only the author')}</span>
              </label>
            </div>
          </section>
        )}

        {!openProcess && (
        <details className="process-section process-advanced">
          <summary>{msg('Advanced')}</summary>
          <div className="process-advanced-body">
            {sides && (
            <label className="connect-field">
              <span>{msg('Drafts are, unless a side says otherwise')}</span>
              <select
                className="review-select"
                value={draft.defaultDraftVisibility}
                onChange={(e) => edit((s) => setDefaultDraftVisibility(s, e.target.value === 'lane' ? 'lane' : 'private'))}
              >
                <option value="private">{draftVisibilityLabel('private')}</option>
                <option value="lane">{draftVisibilityLabel('lane')}</option>
              </select>
            </label>
            )}
            <label className="process-check">
              <input type="checkbox" checked={draft.tickClosesIssue} onChange={(e) => edit((s) => setFlag(s, 'tickClosesIssue', e.target.checked))} />
              <span>{msg('Ticking a comment off closes it')}</span>
            </label>
            {sides && (
              <label className="process-check">
                <input type="checkbox" checked={draft.allowAmendmentWhileOpen} onChange={(e) => edit((s) => setFlag(s, 'allowAmendmentWhileOpen', e.target.checked))} />
                <span>{msg('A comment can be reworded and sent again while it is open')}</span>
              </label>
            )}

            {view.directory.parties.length > 0 &&
              draft.lanes.map((side) => {
                const mode = sidePartyVisibilityMode(side);
                const lead = side.partyVisibility?.leadPartyId ?? view.directory.parties[0]!.id;
                return (
                  <div key={side.id} className="process-card">
                    <strong>{sides ? msg('Firms on {name}', { name: side.name }) : msg('Firms')}</strong>
                    <label className="connect-field">
                      <span>{msg('Firms see')}</span>
                      <select
                        className="review-select"
                        value={mode}
                        onChange={(e) => {
                          const next = e.target.value;
                          if (next === 'open' || next === 'separated') {
                            edit((s) => setSidePartyVisibility(s, side.id, next, lead));
                          }
                        }}
                      >
                        <option value="open">{partyVisibilityLabel('open', sides)}</option>
                        <option value="separated">{partyVisibilityLabel('separated')}</option>
                        {mode === 'custom' && <option value="custom">{partyVisibilityLabel('custom')}</option>}
                      </select>
                    </label>
                    {mode === 'custom' && (
                      <p className="connect-muted">
                        {sides
                          ? msg('This side uses custom firm visibility rules. Choosing Open or Separated will replace them.')
                          : msg('This project uses custom firm visibility rules. Choosing Open or Separated will replace them.')}
                      </p>
                    )}
                    {mode === 'separated' && (
                      <label className="connect-field">
                        <span>{msg('Lead firm')}</span>
                        <select className="review-select" value={lead} onChange={(e) => edit((s) => setSidePartyVisibility(s, side.id, 'separated', e.target.value))}>
                          {view.directory.parties.map((party) => (
                            <option key={party.id} value={party.id}>
                              {party.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                );
              })}

            {draft.gates.map((route) => (
              <div key={route.id} className="process-card">
                <strong>{routeTitle(draft, route)}</strong>
                {route.requiresCheck && (
                  <div className="process-checks" role="group" aria-label={msg('Who checks {route}', { route: routeTitle(draft, route) })}>
                    <span className="connect-muted">{msg('Named checkers (anyone with checking rights on the sending side may also check)')}</span>
                    {people
                      .filter((p) => sideOfPerson(draft, p)?.id === route.fromLaneId)
                      .map((p) => (
                        <label key={p.userId} className="process-check">
                          <input
                            type="checkbox"
                            checked={(route.checkers ?? []).some((c) => c.kind === 'user' && c.id === p.userId)}
                            onChange={(e) => edit((s) => setRouteChecker(s, route.id, p.userId, e.target.checked))}
                          />
                          <span>{p.name}</span>
                        </label>
                      ))}
                  </div>
                )}
                <div className="process-checks" role="group" aria-label={msg('What a checker may do on {route}', { route: routeTitle(draft, route) })}>
                  <span className="connect-muted">{msg('What a checker on the receiving side may do')}</span>
                  {POWER_KEYS.map((key) => (
                    <label key={key} className="process-check">
                      <input type="checkbox" checked={powerOn(route.checkerPowers, key)} onChange={(e) => edit((s) => setCheckerPower(s, route.id, key, e.target.checked))} />
                      <span>{powerLabel(key)}</span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </details>
        )}
      </fieldset>

      {canEdit && (
        <section className={changed || saveError ? 'process-status is-pinned' : 'process-status'} aria-live="polite">
          {errors.length === 0 && warnings.length === 0 ? (
            <p className="process-ok">{checking ? msg('Checking…') : msg('No problems found.')}</p>
          ) : (
            <>
              {errors.length > 0 && (
                <div className="process-banner is-error" role="alert">
                  <strong>{msg('{count, plural, one {# problem to fix before saving} other {# problems to fix before saving}}', { count: errors.length })}</strong>
                  <IssueList issues={errors} nameOf={nameOf} sides={sides} />
                </div>
              )}
              {warnings.length > 0 && (
                <div className="process-banner is-warning">
                  <strong>{msg('{count, plural, one {# thing to look at} other {# things to look at}}', { count: warnings.length })}</strong>
                  <IssueList issues={warnings} nameOf={nameOf} sides={sides} />
                </div>
              )}
            </>
          )}
          {saveError && (
            <div className="connect-error" role="alert">
              {saveError.text}{' '}
              {saveError.stale && (
                <button type="button" className="link" onClick={() => void load()}>
                  {msg('Load their version')}
                </button>
              )}
            </div>
          )}
          {saved && !changed && (
            <p className="process-ok">
              {sides
                ? msg('Saved. Default draft visibility applies to new work; side membership and firm visibility also apply to items shared within a side.')
                : msg('Saved. Default draft visibility applies to new work; firm visibility also applies to items already shared.')}
            </p>
          )}
          <div className="process-actions">
            <button type="button" className="btn primary" disabled={!changed || blocked || saving || checking} onClick={() => void save()}>
              {saving ? msg('Saving…') : msg('Save changes')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!changed || saving}
              onClick={() => {
                setDraft(view.settings);
                setReport(view.validation);
                setSaveError(null);
              }}
            >
              {msg('Discard changes')}
            </button>
          </div>
        </section>
      )}

      {canEdit && !openProcess && sides && (
        <ViewAs getFetch={getFetch} projectId={projectId} scopeId={scopeId} settings={draft} savedSettings={view.settings} people={people} />
      )}
      {pendingConfirm && (
        <AccessChangeConfirmDialog
          preview={pendingConfirm.preview}
          sides={sides}
          busy={saving}
          onCancel={() => setPendingConfirm(null)}
          onConfirm={() => void executeSave(pendingConfirm.settings, pendingConfirm.version)}
        />
      )}
    </div>
  );
}

function IssueList({ issues, nameOf, sides }: { issues: readonly ProcessIssue[]; nameOf: (id: string | undefined) => string | null; sides: boolean }) {
  return (
    <ul>
      {issues.map((issue, i) => (
        <li key={`${issue.code}-${issue.targetId ?? ''}-${i}`}>{issueText(issue, nameOf, sides)}</li>
      ))}
    </ul>
  );
}

function NewRoute({ settings, onAdd }: { settings: ProcessSettings; onAdd: (from: string, to: string) => void }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // Sides come and go as they are edited; a choice for a side that is gone is no choice.
  const known = (id: string) => settings.lanes.some((l) => l.id === id);
  const fromId = known(from) ? from : (settings.lanes[0]?.id ?? '');
  const toId = known(to) && to !== fromId ? to : (settings.lanes.find((l) => l.id !== fromId)?.id ?? '');
  return (
    <div className="process-new-route">
      <label className="connect-field">
        <span>{msg('From')}</span>
        <select className="review-select" value={fromId} onChange={(e) => setFrom(e.target.value)}>
          {settings.lanes.map((side) => (
            <option key={side.id} value={side.id}>
              {side.name}
            </option>
          ))}
        </select>
      </label>
      <label className="connect-field">
        <span>{msg('To')}</span>
        <select className="review-select" value={toId} onChange={(e) => setTo(e.target.value)}>
          {settings.lanes
            .filter((side) => side.id !== fromId)
            .map((side) => (
              <option key={side.id} value={side.id}>
                {side.name}
              </option>
            ))}
        </select>
      </label>
      <button type="button" className="btn" disabled={!fromId || !toId || fromId === toId} onClick={() => onAdd(fromId, toId)}>
        {msg('Add a route')}
      </button>
    </div>
  );
}

function sampleText(item: ViewAsPreview['sample'][number], settings: ProcessSettings): string {
  const side = sideName(settings, item.originLaneId);
  const what = item.itemKind === 'comment' ? msg('comment') : msg('reply');
  if (item.kind === 'draft') {
    return item.visible ? msg('A draft {what} on {side}: seen') : msg('A draft {what} on {side}: hidden');
  }
  return item.visible ? msg('A {what} sent from {side}: seen') : msg('A {what} sent from {side}: hidden');
}

/** What a side, a firm or a person would see and do under the settings as they are now, drawn from a made-up scenario. */
function ViewAs({
  getFetch,
  projectId,
  scopeId,
  settings,
  savedSettings,
  people,
}: {
  getFetch: () => FetchLike;
  projectId: string;
  scopeId?: string;
  settings: ProcessSettings;
  savedSettings: ProcessSettings;
  people: ProcessView['directory']['people'];
}) {
  const [choice, setChoice] = useState('');
  const [preview, setPreview] = useState<{ result: ViewAsPreview; settings: ProcessSettings } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const options: { value: string; label: string; perspective: Perspective }[] = [
    ...settings.lanes.map((side) => ({ value: `lane:${side.id}`, label: msg('Side: {name}', { name: side.name }), perspective: { laneId: side.id } })),
    ...people.map((p) => ({ value: `user:${p.userId}`, label: msg('Person: {name}', { name: p.name }), perspective: { userId: p.userId } })),
  ];
  const chosen = options.find((o) => o.value === choice) ?? options[0];

  const run = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      // The draft is previewed as it stands, so a change can be tried before it is saved.
      const result = await viewProcessAs(projectId, chosen.perspective, settings, scopeId, getFetch());
      setPreview({ result, settings });
    } catch (err) {
      setPreview(null);
      setError(err instanceof ServerClientError && err.code === 'invalid_request' ? msg('That cannot be shown until the problems above are fixed.') : failureText(err, savedSettings));
    } finally {
      setBusy(false);
    }
  };

  const result = preview?.result;
  const shown = preview?.settings ?? settings;
  return (
    <section className="process-section" aria-labelledby="process-viewas-heading">
      <h3 id="process-viewas-heading">{msg('View as')}</h3>
      <p className="connect-muted">{msg('See what a side or a person would see and be able to do. This uses made-up comments, never the project’s own.')}</p>
      <div className="process-new-route">
        <label className="connect-field">
          <span>{msg('View the process as')}</span>
          <select className="review-select" value={chosen?.value ?? ''} onChange={(e) => setChoice(e.target.value)}>
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn" disabled={busy || !chosen} onClick={() => void run()}>
          {busy ? msg('Working…') : msg('Show')}
        </button>
      </div>
      {error && (
        <div className="connect-error" role="alert">
          {error}
        </div>
      )}
      {result && (
        <div className="process-viewas" aria-live="polite">
          <h4>{msg('Drafts')}</h4>
          <ul>
            {result.sides.map((side) => (
              <li key={side.laneId}>
                {side.own
                  ? side.seesDrafts === 'whole_side'
                    ? msg('{name}: sees every draft made on this side', { name: side.name })
                    : msg('{name}: sees only their own drafts, and those they check', { name: side.name })
                  : msg('{name}: sees no drafts', { name: side.name })}
              </li>
            ))}
          </ul>
          <h4>{msg('Can send')}</h4>
          {result.routesOut.length === 0 ? (
            <p className="connect-muted">{msg('Nothing leaves this side.')}</p>
          ) : (
            <ul>
              {result.routesOut.map((route) => (
                <li key={route.gateId}>
                  {route.requiresCheck
                    ? msg('{route}: {kinds}, checked first', { route: route.name, kinds: route.itemKinds.map(itemKindLabel).join(', ') })
                    : msg('{route}: {kinds}', { route: route.name, kinds: route.itemKinds.map(itemKindLabel).join(', ') })}
                  {route.releasers.length > 0 && <span className="connect-muted"> {msg('Sent by {names}', { names: route.releasers.map((p) => p.name).join(', ') })}</span>}
                  {route.requiresCheck && route.checkers.length > 0 && (
                    <span className="connect-muted"> {msg('Checked by {names}', { names: route.checkers.map((p) => p.name).join(', ') })}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <h4>{msg('Receives')}</h4>
          {result.routesIn.length === 0 ? (
            <p className="connect-muted">{msg('Nothing arrives from another side.')}</p>
          ) : (
            <ul>
              {result.routesIn.map((route) => (
                <li key={route.gateId}>{msg('{route}: {kinds}', { route: route.name, kinds: route.itemKinds.map(itemKindLabel).join(', ') })}</li>
              ))}
            </ul>
          )}
          <h4>{msg('Closing')}</h4>
          {result.closing.people.length === 0 ? (
            <p className="connect-muted">{msg('Nobody on the project could close a comment.')}</p>
          ) : (
            <p>{msg('Can be closed by {names}', { names: result.closing.people.map((p) => p.name).join(', ') })}</p>
          )}
          {result.closing.closerNotResponder && <p className="connect-muted">{msg('Someone who replied cannot close it.')}</p>}
          <h4>{msg('A made-up example')}</h4>
          <ul>
            {result.sample.map((item) => (
              <li key={item.id} className={item.visible ? 'process-sample is-seen' : 'process-sample'}>
                {sampleText(item, shown)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
