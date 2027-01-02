export type ProjectRole = 'project_admin' | 'reviewer' | 'viewer';

export interface ServerUser {
  id: string;
  email: string;
  name: string;
  role: 'user' | 'admin';
  isAdmin: boolean;
}

export interface InvitePreview {
  email: string | null;
  name: string | null;
  projectName: string | null;
  scopeName: string | null;
  projectRole?: ProjectRole | null;
  hasAccount: boolean;
  expiresAt: string;
}

export interface ServerProjectSummary {
  id: string;
  name: string;
  number: string | null;
  description?: string | null;
  role?: ProjectRole | null;
  /** Whether the project currently has an active admin. Absent on older servers. */
  hasActiveAdmin?: boolean;
  /** True only when this server lets this person assign an admin to this project right now. */
  canAssignAdmin?: boolean;
  /** True when the signed-in member is not on any side of this project yet. Absent on older servers. */
  needsSide?: boolean;
  /** With {@link needsSide}: the project has only one side, so none is named. */
  oneSide?: boolean;
  createdAt: string;
  /** In the list of projects, for one the person is on: its admins. */
  admins?: ProjectContact[];
}

export interface ServerSessionSummary {
  id: string;
  projectId: string;
  projectName: string;
  kind: 'review' | 'session';
  name: string;
  state: 'open' | 'locked' | 'closed' | null;
  createdAt: string;
}

/** Someone to ask when the server cannot be reached. */
export interface ProjectContact {
  name: string;
  email: string;
}

export interface ServerSessionsResponse {
  projects: ServerProjectSummary[];
  sessions: ServerSessionSummary[];
  /** On a server hosted on someone's computer: who hosts it, where they are on one of the projects. */
  hostedBy?: ProjectContact;
  /** Whether this person may create projects. A server too old to say lets everyone. */
  canCreateProjects?: boolean;
  /** A server admin to ask, sent only to somebody who may not. */
  serverAdminName?: string;
}

export interface CreateProjectInput {
  name: string;
  number?: string | null;
  description?: string | null;
}

export interface CreateProjectResponse {
  project: ServerProjectSummary;
  scope: ServerSessionSummary;
  lane: { id: string; name: string };
  role: ProjectRole;
}

export interface ProjectMember {
  userId: string;
  email: string;
  name: string;
  role: ProjectRole;
  state: 'invited' | 'active';
  createdAt: string;
}

export interface PendingProjectInvite {
  id: string;
  email: string | null;
  name: string | null;
  role: ProjectRole;
  expiresAt: string;
  createdAt: string;
}

export interface ProjectMembersResponse {
  role: ProjectRole;
  members: ProjectMember[];
  invites: PendingProjectInvite[];
}

export interface CreateProjectInviteInput {
  email?: string | null;
  name?: string | null;
  role: ProjectRole;
}

export interface CreateProjectInviteResponse {
  invite: PendingProjectInvite;
  token: string;
  inviteUrl: string;
}

export interface AssignAdminCandidate {
  id: string;
  name: string;
  email: string;
}

export interface AssignProjectAdminResponse {
  ok: true;
  assigned: {
    userId: string;
    name: string;
  };
}

/** Two-factor state of the signed-in account. `available` is false when the server has no key for it. */
export interface TotpStatus {
  enabled: boolean;
  remainingRecoveryCodes: number;
  available: boolean;
}

/** What an authenticator app needs to be set up, before the first code has been confirmed. */
export interface TotpEnrollment {
  /** The key as base32 text, for typing in by hand. */
  secret: string;
  /** The `otpauth://` link behind the QR code. */
  otpauthUri: string;
  issuer: string;
  account: string;
}

/** One place the account is signed in: a browser, or a desktop app on a device. */
export interface AccountSession {
  id: string;
  kind: 'web' | 'desktop';
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  /** The browser's user agent for the web, the device name for desktop. */
  userAgent: string | null;
  isCurrent: boolean;
}

export class ServerClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = 'ServerClientError';
    this.status = status;
    this.code = code;
  }
}

/**
 * The password was right but the account has two-factor on: the sign-in is finished with
 * `verifyMfa` and a code from the person's authenticator app (or a recovery code).
 */
export class MfaRequiredError extends ServerClientError {
  readonly challengeToken: string;

  constructor(challengeToken: string) {
    super(200, 'mfa_required');
    this.name = 'MfaRequiredError';
    this.challengeToken = challengeToken;
  }
}

/** Names who a request is made for; the server refuses it when the cookie is someone else's. */
export const EXPECTED_USER_HEADER = 'x-redcolumn-user';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ServerClient {
  me(): Promise<ServerUser | null>;
  /** Throws `MfaRequiredError` when the account needs a second step. */
  login(email: string, password: string): Promise<ServerUser>;
  /** The second step of a sign-in: an authenticator code or a recovery code. */
  verifyMfa(challengeToken: string, code: string): Promise<ServerUser>;
  logout(): Promise<void>;
  totpStatus(): Promise<TotpStatus>;
  totpSetup(password: string): Promise<TotpEnrollment>;
  /** Turns two-factor on; returns the recovery codes, which are shown once. */
  totpConfirm(code: string): Promise<string[]>;
  totpDisable(password: string, code: string): Promise<void>;
  listAccountSessions(): Promise<AccountSession[]>;
  revokeAccountSession(sessionId: string): Promise<void>;
  /** Signs out every browser and desktop device, this one included. */
  revokeAllAccountSessions(): Promise<void>;
  previewInvite(token: string): Promise<InvitePreview>;
  acceptInvite(token: string, input?: { email?: string; name?: string; password?: string }): Promise<ServerUser>;
  listSessions(): Promise<ServerSessionsResponse>;
  createProject(input: CreateProjectInput): Promise<CreateProjectResponse>;
  getProject(projectId: string): Promise<{ project: ServerProjectSummary; role: ProjectRole }>;
  listProjectMembers(projectId: string): Promise<ProjectMembersResponse>;
  createProjectInvite(projectId: string, input: CreateProjectInviteInput): Promise<CreateProjectInviteResponse>;
  revokeProjectInvite(projectId: string, inviteId: string): Promise<void>;
  updateProjectMemberRole(projectId: string, userId: string, role: ProjectRole): Promise<ProjectMember>;
  removeProjectMember(projectId: string, userId: string): Promise<void>;
  listAssignAdminCandidates(projectId: string): Promise<AssignAdminCandidate[]>;
  assignProjectAdmin(projectId: string, userId: string): Promise<AssignProjectAdminResponse>;
}

async function readErrorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === 'string' && body.error.length > 0) {
      return body.error;
    }
  } catch {
    // Non-JSON error body.
  }
  if (res.status === 429) return 'rate_limited';
  if (res.status === 401) return 'unauthenticated';
  if (res.status === 403) return 'forbidden';
  if (res.status === 404) return 'not_found';
  return `http_${res.status}`;
}

/**
 * Typed same-origin HTTP client for the redcolumn server.
 * Always sends `credentials: 'same-origin'` so session cookies stay HttpOnly and
 * never touches `localStorage` or `sessionStorage`.
 */
export function createServerClient(fetchImpl: FetchLike): ServerClient {
  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('accept', 'application/json');
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const res = await fetchImpl(path, {
      ...init,
      credentials: 'same-origin',
      headers,
    });
    if (!res.ok) {
      throw new ServerClientError(res.status, await readErrorCode(res));
    }
    return (await res.json()) as T;
  }

  return {
    async me(): Promise<ServerUser | null> {
      const res = await fetchImpl('/auth/me', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      if (res.status === 401) return null;
      if (!res.ok) {
        throw new ServerClientError(res.status, await readErrorCode(res));
      }
      const data = (await res.json()) as { user: ServerUser };
      return data.user;
    },

    async login(email: string, password: string): Promise<ServerUser> {
      const data = await requestJson<{ user?: ServerUser; mfaRequired?: boolean; challengeToken?: string }>(
        '/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        },
      );
      if (data.mfaRequired && typeof data.challengeToken === 'string') {
        throw new MfaRequiredError(data.challengeToken);
      }
      if (!data.user) throw new ServerClientError(200, 'invalid_response');
      return data.user;
    },

    async verifyMfa(challengeToken: string, code: string): Promise<ServerUser> {
      const data = await requestJson<{ user: ServerUser }>('/api/auth/totp/verify', {
        method: 'POST',
        body: JSON.stringify({ challengeToken, code }),
      });
      return data.user;
    },

    async totpStatus(): Promise<TotpStatus> {
      return requestJson<TotpStatus>('/api/auth/totp/status', { method: 'GET', cache: 'no-store' });
    },

    async totpSetup(password: string): Promise<TotpEnrollment> {
      return requestJson<TotpEnrollment>('/api/auth/totp/setup', {
        method: 'POST',
        body: JSON.stringify({ password }),
      });
    },

    async totpConfirm(code: string): Promise<string[]> {
      const data = await requestJson<{ recoveryCodes: string[] }>('/api/auth/totp/confirm', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      return data.recoveryCodes;
    },

    async totpDisable(password: string, code: string): Promise<void> {
      await requestJson<{ enabled: boolean }>('/api/auth/totp/disable', {
        method: 'POST',
        body: JSON.stringify({ password, code }),
      });
    },

    async listAccountSessions(): Promise<AccountSession[]> {
      const data = await requestJson<{ sessions: AccountSession[] }>('/api/auth/sessions', {
        method: 'GET',
        cache: 'no-store',
      });
      return data.sessions;
    },

    async revokeAccountSession(sessionId: string): Promise<void> {
      await requestJson<{ ok: boolean }>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    },

    async revokeAllAccountSessions(): Promise<void> {
      await requestJson<{ ok: boolean }>('/api/auth/sessions/revoke-all', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    },

    async logout(): Promise<void> {
      await requestJson<{ ok: boolean }>('/auth/logout', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    },

    async previewInvite(token: string): Promise<InvitePreview> {
      const data = await requestJson<{ invite: InvitePreview }>(`/api/invites/${encodeURIComponent(token)}`, {
        method: 'GET',
        cache: 'no-store',
      });
      return data.invite;
    },

    async acceptInvite(
      token: string,
      input: { email?: string; name?: string; password?: string } = {},
    ): Promise<ServerUser> {
      const data = await requestJson<{ ok: boolean; user: ServerUser }>(
        `/api/invites/${encodeURIComponent(token)}/accept`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
      return data.user;
    },

    async listSessions(): Promise<ServerSessionsResponse> {
      return requestJson<ServerSessionsResponse>('/api/sessions', {
        method: 'GET',
        cache: 'no-store',
      });
    },

    async createProject(input: CreateProjectInput): Promise<CreateProjectResponse> {
      return requestJson<CreateProjectResponse>('/api/projects', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    async getProject(projectId: string): Promise<{ project: ServerProjectSummary; role: ProjectRole }> {
      return requestJson<{ project: ServerProjectSummary; role: ProjectRole }>(
        `/api/projects/${encodeURIComponent(projectId)}`,
        {
          method: 'GET',
          cache: 'no-store',
        },
      );
    },

    async listProjectMembers(projectId: string): Promise<ProjectMembersResponse> {
      return requestJson<ProjectMembersResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/members`,
        {
          method: 'GET',
          cache: 'no-store',
        },
      );
    },

    async createProjectInvite(
      projectId: string,
      input: CreateProjectInviteInput,
    ): Promise<CreateProjectInviteResponse> {
      return requestJson<CreateProjectInviteResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/invites`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      );
    },

    async revokeProjectInvite(projectId: string, inviteId: string): Promise<void> {
      await requestJson<{ ok: boolean; inviteId: string }>(
        `/api/projects/${encodeURIComponent(projectId)}/invites/${encodeURIComponent(inviteId)}`,
        {
          method: 'DELETE',
        },
      );
    },

    async updateProjectMemberRole(
      projectId: string,
      userId: string,
      role: ProjectRole,
    ): Promise<ProjectMember> {
      const data = await requestJson<{ member: ProjectMember }>(
        `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ role }),
        },
      );
      return data.member;
    },

    async removeProjectMember(projectId: string, userId: string): Promise<void> {
      await requestJson<{ ok: boolean; userId: string }>(
        `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`,
        {
          method: 'DELETE',
        },
      );
    },

    async listAssignAdminCandidates(projectId: string): Promise<AssignAdminCandidate[]> {
      const data = await requestJson<{ accounts: AssignAdminCandidate[] }>(
        `/api/projects/${encodeURIComponent(projectId)}/assign-admin`,
        {
          method: 'GET',
          cache: 'no-store',
        },
      );
      return Array.isArray(data.accounts) ? data.accounts : [];
    },

    async assignProjectAdmin(projectId: string, userId: string): Promise<AssignProjectAdminResponse> {
      return requestJson<AssignProjectAdminResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/assign-admin`,
        {
          method: 'POST',
          body: JSON.stringify({ userId }),
        },
      );
    },
  };
}
