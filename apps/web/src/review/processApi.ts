import { getJson, responseError, type FetchLike } from './documentsApi.ts';

/*
 * The review process of a project, as the server describes it (services/server/src/processRoutes.ts).
 * The web app does not depend on the policy package, so the shapes it reads are written out here;
 * the server is the one that checks them, and tells the editor what is wrong.
 */

export type ProcessPresetId = 'one_side' | 'two_sides' | 'three_sides';
export type DraftVisibility = 'private' | 'lane';
export type RouteItemKind = 'comment' | 'response' | 'status';
export type ProjectRole = 'project_admin' | 'reviewer' | 'viewer';

export type SideMember = { kind: 'user' | 'group' | 'party'; id: string };
export type DraftChecker = { kind: 'user' | 'group'; id: string };

export interface PartyVisibility {
  mode: 'open' | 'separated' | 'custom';
  leadPartyId?: string | null;
  pairs?: { viewerPartyId: string; ownerPartyId: string }[];
}

export interface Side {
  id: string;
  name: string;
  members: SideMember[];
  defaultDraftVisibility?: DraftVisibility;
  partyVisibility?: PartyVisibility;
}

export interface CheckerPowers {
  approve: boolean;
  addNotes: boolean;
  return: boolean;
  editWording: boolean;
  delete: boolean;
  originatorSeesEdits: boolean;
  originatorMayOverride: { return: boolean; edit: boolean; delete: boolean };
}

export interface Route {
  id: string;
  name: string;
  fromLaneId: string;
  toLaneIds: string[];
  itemKinds: RouteItemKind[];
  requiresCheck: boolean;
  checkers?: DraftChecker[];
  checkerPowers?: CheckerPowers;
}

export type CloserRule =
  | { kind: 'author' }
  | { kind: 'assignee' }
  | { kind: 'designer' }
  | { kind: 'role'; role: string }
  | { kind: 'user' | 'group' | 'party' | 'lane'; id: string };

export interface ProcessSettings {
  defaultDraftVisibility: DraftVisibility;
  tickClosesIssue: boolean;
  allowAmendmentWhileOpen: boolean;
  /** When true (only on single-side open projects), reviewers may change, move and delete anyone's markups, comments and replies. */
  reviewersMayEditAny?: boolean;
  onlyAuthorMayEdit?: boolean;
  lanes: Side[];
  gates: Route[];
  closing: { allowedClosers: CloserRule[]; closerNotResponder?: boolean };
}

export interface ProcessIssue {
  severity: 'error' | 'warning';
  code: string;
  /** English, for logs. What the person reads is made from the code. */
  message: string;
  targetId?: string;
}

export interface ProcessReport {
  ok: boolean;
  issues: ProcessIssue[];
}

export interface ProcessPerson {
  userId: string;
  name: string;
  email: string;
  role: ProjectRole;
  state: 'active' | 'invited';
  partyId: string | null;
  groupIds: string[];
}

export interface ProcessView {
  projectId: string;
  scopeId: string;
  scopeKind: 'review' | 'session';
  scopeName: string;
  insideReview: boolean;
  canEdit: boolean;
  preset: ProcessPresetId | 'custom';
  version: string;
  settings: ProcessSettings;
  derived: { autoReleaseOnCreate: boolean; numberingMode: 'on_create' | 'on_first_crossing' };
  directory: {
    people: ProcessPerson[];
    parties: { id: string; name: string; contractRole: string }[];
    groups: { id: string; name: string; partyId?: string | null }[];
  };
  validation: ProcessReport | null;
}

export interface ValidatedProcess extends ProcessReport {
  settings: ProcessSettings;
  preset: ProcessPresetId | 'custom';
}

export type Perspective = { laneId: string } | { partyId: string } | { userId: string };

export interface PersonRef {
  userId: string;
  name: string;
}

export interface ViewAsPreview {
  perspective: { kind: 'lane' | 'party' | 'user'; laneIds: string[]; partyId: string | null; userId: string | null };
  sides: {
    laneId: string;
    name: string;
    own: boolean;
    draftVisibility: DraftVisibility;
    seesDrafts: 'none' | 'author_and_checkers' | 'whole_side';
    receivesFrom: string[];
  }[];
  routesOut: ViewAsRoute[];
  routesIn: ViewAsRoute[];
  partiesSeen: { laneId: string; partyIds: string[] }[];
  closing: {
    rules: CloserRule[];
    people: PersonRef[];
    authorMayClose: boolean;
    assigneeMayClose: boolean;
    closerNotResponder: boolean;
    tickClosesIssue: boolean;
  };
  sample: {
    id: string;
    itemKind: 'comment' | 'response';
    originLaneId: string;
    originPartyId: string | null;
    kind: 'draft' | 'released';
    viaGateId: string | null;
    visible: boolean;
    visibility: 'draft' | 'internal' | 'released' | null;
  }[];
}

export interface ViewAsRoute {
  gateId: string;
  name: string;
  fromLaneId: string;
  toLaneIds: string[];
  itemKinds: RouteItemKind[];
  requiresCheck: boolean;
  releasers: PersonRef[];
  checkers: PersonRef[];
  checkerPowers: CheckerPowers | null;
}

/** What the server sent back when it refused a save, beyond its code. */
export class ProcessSaveError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: ProcessIssue[];
  readonly laneIds: string[];

  constructor(status: number, code: string, issues: ProcessIssue[] = [], laneIds: string[] = []) {
    super(code);
    this.name = 'ProcessSaveError';
    this.status = status;
    this.code = code;
    this.issues = issues;
    this.laneIds = laneIds;
  }
}

const processPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/process`;

async function sendJson<T>(method: 'POST' | 'PUT', path: string, body: unknown, fetchImpl: FetchLike): Promise<T> {
  const res = await fetchImpl(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return (await res.json()) as T;
  // A refused save says what is wrong with the settings, or which sides have work on them.
  const detail = await res
    .clone()
    .json()
    .then((body: unknown) => (body && typeof body === 'object' ? (body as { error?: unknown; issues?: unknown; laneIds?: unknown }) : null))
    .catch(() => null);
  if (detail && (Array.isArray(detail.issues) || Array.isArray(detail.laneIds))) {
    throw new ProcessSaveError(
      res.status,
      typeof detail.error === 'string' ? detail.error : `http_${res.status}`,
      Array.isArray(detail.issues) ? (detail.issues as ProcessIssue[]) : [],
      Array.isArray(detail.laneIds) ? (detail.laneIds as string[]) : [],
    );
  }
  throw await responseError(res);
}

export function getProcess(projectId: string, scopeId: string | undefined, fetchImpl: FetchLike): Promise<ProcessView> {
  const query = scopeId ? `?scopeId=${encodeURIComponent(scopeId)}` : '';
  return getJson<ProcessView>(`${processPath(projectId)}${query}`, fetchImpl);
}

/** Checks settings, or what a preset would make of the project, without storing anything. */
export function validateProcess(
  projectId: string,
  input: { settings: ProcessSettings } | { preset: ProcessPresetId },
  scopeId: string | undefined,
  fetchImpl: FetchLike,
): Promise<ValidatedProcess> {
  return sendJson<ValidatedProcess>('POST', `${processPath(projectId)}/validate`, { ...input, ...(scopeId ? { scopeId } : {}) }, fetchImpl);
}

export function saveProcess(
  projectId: string,
  settings: ProcessSettings,
  baseVersion: string,
  scopeId: string | undefined,
  fetchImpl: FetchLike,
): Promise<ProcessView> {
  return sendJson<ProcessView>('PUT', processPath(projectId), { settings, baseVersion, ...(scopeId ? { scopeId } : {}) }, fetchImpl);
}

/** What a side, a firm or a person would see and do, with `settings` when given and as stored otherwise. */
export function viewProcessAs(
  projectId: string,
  perspective: Perspective,
  settings: ProcessSettings | undefined,
  scopeId: string | undefined,
  fetchImpl: FetchLike,
): Promise<ViewAsPreview> {
  return sendJson<ViewAsPreview>(
    'POST',
    `${processPath(projectId)}/view-as`,
    { perspective, ...(settings ? { settings } : {}), ...(scopeId ? { scopeId } : {}) },
    fetchImpl,
  );
}
