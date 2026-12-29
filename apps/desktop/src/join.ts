/**
 * Joining a workspace hosted on someone's computer from an invite link (joinLink.ts): everything
 * between the link and the open project, with what the page shows at each step.
 *
 * Nothing is sent anywhere until the person says they want to (`connect`), and nothing is stored
 * until the invite has been accepted (a workspace added before may be moved to the address that
 * answers). The invite token, the passwords' answers and the sign-in
 * tokens stay here: the page is given only a `JoinView`. Nothing here is logged, and no error
 * leaves here.
 */
import { readAnswer } from './answer';
import { SignInClosed } from './loopback';
import { sendDirect, type DirectTokens } from './directSignIn';
import { parseHostBlock, shownText } from './hostBlock';
import { parseJoinLink, type JoinLink, type JoinLinkResult } from './joinLink';
import type { DesktopServers, DesktopServerUser, HostedTrial } from './servers';

export type JoinProblem =
  | 'bad-link'
  /** Made by a newer redcolumn than this one. */
  | 'newer-link'
  | 'not-allowed'
  | 'address-in-use'
  | 'wrong-computer'
  | 'unreachable'
  | 'used'
  | 'expired'
  | 'turned-off'
  | 'not-found'
  /** As many hosted workspaces are kept as can be. */
  | 'full'
  | 'too-many'
  /** The hosting computer's redcolumn cannot take this app. */
  | 'update-host'
  | 'email-mismatch'
  | 'account-exists'
  | 'password-short'
  | 'invalid-email'
  | 'invalid-name'
  | 'credentials'
  | 'code'
  | 'code-expired'
  | 'two-factor-unavailable'
  /** The project is split into lanes, and the invite does not say which. */
  | 'lane'
  /** A used link, and the account signed in to is on no project there. */
  | 'no-project'
  /** Someone else is signed in than when they were shown. */
  | 'account-changed'
  /** Joined on the server, and this computer could not save it. */
  | 'not-saved'
  | 'failed';

export interface JoinPerson {
  name: string;
  email: string;
}

export type JoinView =
  | { step: 'none' }
  /** Asking whether to contact the computer at all. `computer` is from the link. */
  | { step: 'confirm'; computer: string; problem?: JoinProblem }
  | {
      step: 'invite';
      computer: string;
      project: string | null;
      /** The address the invite is for, when it names one. */
      email: string | null;
      hasAccount: boolean;
      /** Who is signed in to this workspace on this computer already. */
      current: JoinPerson | null;
      problem?: JoinProblem;
    }
  /** The link has been used: signing in shows whether this person was the one who used it. */
  | { step: 'used'; computer: string; problem?: JoinProblem }
  /** Accepted, and not yet saved here: only the saving is left to do. */
  | { step: 'save'; computer: string; project: string | null; problem?: JoinProblem }
  /** The two-factor step of signing in. */
  | { step: 'code'; computer: string; project: string | null; problem?: JoinProblem }
  | {
      step: 'done';
      computer: string;
      project: string | null;
      projectId: string | null;
      /** The key the page names this server by. */
      server: string;
      /** The pages must be loaded again before they may connect to it. */
      reload: boolean;
    }
  | { step: 'failed'; computer: string | null; problem: JoinProblem };

export type JoinServers = Pick<DesktopServers, 'tryHosted' | 'list' | 'getAccessToken' | 'mayConnect' | 'endTrialSession'>;

/** As long as a server is given to answer. */
const ANSWER_MS = 30_000;
const MAX_PROJECT = 200;
const MAX_EMAIL = 320;
const MAX_NAME = 200;
const MAX_PASSWORD = 16 * 1024;
const MIN_PASSWORD = 8;
const MAX_CODE = 64;
const MAX_LINK_TEXT = 4000;
/** A person's projects, with all their sessions: more than any other answer. */
const SESSIONS_BYTES = 4 * 1024 * 1024;

/** Problems there is no way past on this link. */
const FINAL: ReadonlySet<JoinProblem> = new Set([
  'bad-link',
  'newer-link',
  'not-allowed',
  'address-in-use',
  'wrong-computer',
  'expired',
  'turned-off',
  'not-found',
  'full',
  'update-host',
  'lane',
  'no-project',
]);

const INVITE_PROBLEMS: Record<string, JoinProblem> = {
  invite_not_found: 'not-found',
  invite_already_accepted: 'used',
  invite_expired: 'expired',
  invite_revoked: 'turned-off',
  lane_unresolved: 'lane',
  email_mismatch: 'email-mismatch',
  account_exists: 'account-exists',
  invalid_password: 'password-short',
  invalid_email: 'invalid-email',
  invalid_name: 'invalid-name',
};

/** What the computer is called before anyone has asked it: the first name in the link, else its address. */
export function computerInLink(addresses: readonly string[]): string {
  const hosts = addresses.map((a) => a.slice(0, a.lastIndexOf(':')));
  const named = hosts.find((h) => !/^[\d.]+$/.test(h)) ?? hosts[0] ?? '';
  return named.replace(/\.local$/, '');
}

interface Invite {
  project: string | null;
  email: string | null;
  hasAccount: boolean;
}

interface Session {
  link: JoinLink;
  computer: string;
  trial?: HostedTrial;
  name?: string | null;
  invite?: Invite;
  current?: JoinPerson | null;
  challenge?: string;
  /** The link has been used already. */
  used?: boolean;
  /** Set once the server has let the person in: what is left to save. */
  accepted?: { projectId: string | null; tokens?: DirectTokens & { user: DesktopServerUser } };
}

type Done = Extract<JoinView, { step: 'done' }>;

export class JoinFlow {
  private view: JoinView = { step: 'none' };
  private session: Session | null = null;
  /** Counts sessions begun and ended: an answer for an earlier one is dropped. */
  private turn = 0;
  /** A request is out; a second is not started. */
  private busy = false;
  /** An account may be being made or the invite spent: cancelling would lose track of it. */
  private accepting = false;
  /** A join still waiting for its reload, while another link is dealt with. */
  private finished: Done | null = null;
  private servers: JoinServers;
  private deviceName: string;

  constructor(servers: JoinServers, deviceName: string) {
    this.servers = servers;
    this.deviceName = deviceName;
  }

  state(): JoinView {
    const view = this.view;
    if (view.step !== 'done') return view;
    // Asked afresh: the pages may have been loaded again since.
    const origin = this.servers.list().servers.find((s) => s.hostId && `host:${s.hostId}` === view.server)?.origin;
    return { ...view, reload: !!origin && !this.servers.mayConnect(origin) };
  }

  /**
   * A link is being asked about or joined: another must not take its place. A finished join that
   * still waits for a reload has nothing left to lose, and gives way.
   */
  get active(): boolean {
    return this.view.step !== 'none' && this.view.step !== 'failed' && this.view.step !== 'done';
  }

  /** A link that was opened. Ignored while another is being joined. */
  receive(result: JoinLinkResult): boolean {
    if (this.active) return false;
    this.begin(result);
    return true;
  }

  /** A link that was pasted. */
  read(text: string): JoinView {
    if (!this.active) this.begin(parseJoinLink(typeof text === 'string' ? text.slice(0, MAX_LINK_TEXT).trim() : ''));
    return this.state();
  }

  private begin(result: JoinLinkResult): void {
    if (this.view.step === 'done') this.finished = this.view;
    this.turn++;
    this.session = null;
    this.busy = false;
    this.accepting = false;
    if (!result.ok) {
      this.view = { step: 'failed', computer: null, problem: result.reason === 'version' ? 'newer-link' : 'bad-link' };
      return;
    }
    const computer = computerInLink(result.link.addresses);
    this.session = { link: result.link, computer };
    this.view = { step: 'confirm', computer };
  }

  cancel(): JoinView {
    if (this.accepting) return this.state();
    this.turn++;
    // With a request out, the step that sent it discards the trial once it has ended what that made.
    if (!this.busy && this.session) this.drop(this.session);
    this.session = null;
    this.busy = false;
    // Dismissing anything else comes back to a join that has not had its reload.
    this.view = this.view.step === 'done' ? { step: 'none' } : (this.finished ?? { step: 'none' });
    this.finished = null;
    return this.state();
  }

  /** Ends a session that was accepted and not saved, then lets the trial go. */
  private drop(session: Session): void {
    const tokens = session.accepted?.tokens;
    const { trial } = session;
    if (!trial) return;
    if (tokens) void this.servers.endTrialSession(trial, tokens.refreshToken).finally(() => trial.discard());
    else trial.discard();
  }

  /** Runs one step at a time, and drops what it finds if the session has ended meanwhile. */
  private async step(from: readonly JoinView['step'][], run: (session: Session, live: () => boolean) => Promise<void>): Promise<JoinView> {
    const session = this.session;
    if (!session || this.busy || !from.includes(this.view.step)) return this.state();
    const turn = this.turn;
    const live = () => this.turn === turn;
    this.busy = true;
    try {
      await run(session, live);
    } catch {
      // Not logged: it could quote the link. Every expected failure has been named already.
      if (live()) this.problem('failed');
    } finally {
      if (live()) {
        this.busy = false;
        this.accepting = false;
      } else {
        session.trial?.discard();
      }
    }
    return this.state();
  }

  /** Shows the problem where the person can do something about it, or ends the join. */
  private problem(problem: JoinProblem): void {
    const session = this.session;
    if (!session) return;
    if (problem === 'used' && !session.used) {
      session.used = true;
      // The name is kept to find the project by, and shown only to someone who is on it.
      session.invite = { project: session.invite?.project ?? null, email: null, hasAccount: true };
      this.view = { step: 'used', computer: session.computer };
    } else if (FINAL.has(problem) || problem === 'used') {
      session.trial?.discard();
      this.session = null;
      this.view = { step: 'failed', computer: session.computer, problem };
    } else if (this.view.step !== 'none' && this.view.step !== 'done' && this.view.step !== 'failed') {
      this.view = { ...this.view, problem };
    }
  }

  private async send(session: Session, path: string, init: RequestInit = {}, limit?: number): Promise<{ status: number; body: Record<string, unknown> | null } | null> {
    try {
      const res = await session.trial!.send(path, { ...init, signal: AbortSignal.timeout(ANSWER_MS) });
      let long = false;
      const body = await readAnswer(res, limit, () => (long = true));
      return long ? null : { status: res.status, body };
    } catch {
      return null;
    }
  }

  private refusal(reply: { status: number; body: Record<string, unknown> | null }): JoinProblem {
    if (reply.status === 429) return 'too-many';
    const code = reply.body?.error;
    if (typeof code === 'string' && Object.hasOwn(INVITE_PROBLEMS, code)) return INVITE_PROBLEMS[code]!;
    return 'failed';
  }

  /** The person wants to: from here the computer is contacted. */
  connect(): Promise<JoinView> {
    return this.step(['confirm'], async (session, live) => {
      this.view = { step: 'confirm', computer: session.computer };
      session.trial?.discard();
      session.trial = undefined;
      const tried = await this.servers.tryHosted({ hostId: session.link.hostId, addresses: session.link.addresses });
      if (!live()) {
        if ('trial' in tried) tried.trial.discard();
        return;
      }
      if (!('trial' in tried)) {
        this.problem(tried.result === 'wrong-key' || tried.result === 'not-tls' ? 'wrong-computer' : tried.result);
        return;
      }
      session.trial = tried.trial;
      const config = await this.send(session, '/config.json');
      if (!live()) return;
      // An error or a cut-off answer says nothing about which redcolumn it runs.
      if (config?.status !== 200 || !config.body) return this.problem('unreachable');
      const block = parseHostBlock(config.body.host, session.link.hostId);
      session.name = block?.name ?? null;
      if (session.name) session.computer = session.name;
      // Without signing in from the app there is no way in: the browser refuses this server.
      if ((config.body.auth as { desktopDirect?: unknown } | undefined)?.desktopDirect !== true) return this.problem('update-host');

      const preview = await this.send(session, `/api/invites/${encodeURIComponent(session.link.token)}`);
      if (!live()) return;
      session.used = false;
      if (!preview) return this.problem('unreachable');
      const invite = preview.body?.invite as Record<string, unknown> | undefined;
      if (preview.status !== 200 || !invite) return this.problem(this.refusal(preview));
      session.invite = {
        project: shownText(invite.projectName, MAX_PROJECT),
        email: shownText(invite.email, MAX_EMAIL),
        hasAccount: invite.hasAccount === true,
      };
      session.current = await this.signedIn(session);
      if (!live()) return;
      this.view = { step: 'invite', computer: session.computer, ...session.invite, current: session.current };
    });
  }

  /** The access token of whoever is signed in to this workspace here, asked at an address that answers. */
  private async held(session: Session) {
    await session.trial!.adopt();
    return this.servers.getAccessToken(`host:${session.link.hostId}`).catch(() => null);
  }

  private async signedIn(session: Session): Promise<JoinPerson | null> {
    if (!session.trial!.known) return null;
    const token = await this.held(session);
    if (!token) return null;
    const name = shownText(token.user.name, MAX_NAME);
    const email = shownText(token.user.email, MAX_EMAIL);
    return email ? { name: name ?? email, email } : null;
  }

  private showInvite(session: Session, problem?: JoinProblem, patch: Partial<Invite> = {}): void {
    session.invite = { ...session.invite!, ...patch };
    if (session.used) {
      this.view = { step: 'used', computer: session.computer, ...(problem ? { problem } : {}) };
      return;
    }
    this.view = {
      step: 'invite',
      computer: session.computer,
      ...session.invite,
      current: session.current ?? null,
      ...(problem ? { problem } : {}),
    };
  }

  /** A new person: makes the account the invite allows, which signs in. */
  create(input: { name: string; email: string; password: string }): Promise<JoinView> {
    return this.step(['invite'], async (session, live) => {
      const name = input.name.trim();
      const email = (session.invite!.email ?? input.email).trim();
      this.showInvite(session);
      if (!name || name.length > MAX_NAME) return this.problem('invalid-name');
      if (!email || email.length > MAX_EMAIL) return this.problem('invalid-email');
      if (input.password.length < MIN_PASSWORD || input.password.length > 1024) return this.problem('password-short');
      this.accepting = true;
      const reply = await this.send(session, '/api/auth/desktop/invite', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ invite_token: session.link.token, name, email, password: input.password, device_name: this.deviceName }),
      });
      if (!live()) return;
      if (!reply) return this.problem('unreachable');
      // 404 without the invite's own code is a server without the route.
      if (reply.status === 404 && reply.body?.error !== 'invite_not_found') return this.problem('update-host');
      if (reply.status !== 200) {
        const problem = this.refusal(reply);
        if (problem === 'account-exists') return this.showInvite(session, problem, { hasAccount: true });
        return this.problem(problem);
      }
      const tokens = tokensOf(reply.body);
      if (!tokens) return this.problem('failed');
      const projects = (await this.projects(session, tokens.accessToken)) ?? [];
      await this.finish(session, pick(projects, [], session.invite!.project), tokens);
    });
  }

  /** An account that exists: signs in, and then accepts the invite as that person. */
  signIn(input: { email: string; password: string }): Promise<JoinView> {
    return this.step(['invite', 'used'], async (session, live) => {
      const fixed = session.invite!.email;
      const email = input.email.trim();
      this.showInvite(session);
      if (fixed && email.toLowerCase() !== fixed.toLowerCase()) return this.problem('email-mismatch');
      if (!email || email.length > MAX_EMAIL || !input.password || input.password.length > MAX_PASSWORD) return this.problem('credentials');
      await this.direct(session, live, '/api/auth/desktop/password', { email, password: input.password });
    });
  }

  code(code: string): Promise<JoinView> {
    return this.step(['code'], async (session, live) => {
      this.view = { step: 'code', computer: session.computer, project: session.used ? null : session.invite!.project };
      if (!code || code.length > MAX_CODE) return this.problem('code');
      await this.direct(session, live, '/api/auth/desktop/mfa', { challenge_token: session.challenge!, code });
    });
  }

  /** Back from the two-factor step to the password. */
  restart(): JoinView {
    if (!this.busy && this.view.step === 'code' && this.session) this.showInvite(this.session);
    return this.state();
  }

  private async direct(session: Session, live: () => boolean, route: string, fields: Record<string, string>): Promise<void> {
    const trial = session.trial!;
    const reply = await sendDirect(
      (url, init) => trial.send(new URL(String(url)).pathname, init),
      new URL(route, 'https://host.invalid').href,
      { ...fields, device_name: this.deviceName },
    );
    const tokens = 'tokens' in reply && isUser(reply.tokens.user) ? { ...reply.tokens, user: reply.tokens.user } : null;
    if (!live()) {
      if (tokens) await this.servers.endTrialSession(trial, tokens.refreshToken);
      return;
    }
    if ('mfaRequired' in reply) {
      session.challenge = reply.challengeToken;
      this.view = { step: 'code', computer: session.computer, project: session.used ? null : session.invite!.project };
      return;
    }
    if ('error' in reply) {
      if (reply.error === 'expired') return this.showInvite(session, 'code-expired');
      const problem: JoinProblem =
        reply.error === 'off' ? 'update-host' : reply.error === 'wrong-computer' ? 'wrong-computer' : reply.error === 'interrupted' ? 'failed' : reply.error;
      return this.problem(problem);
    }
    if (!tokens) return this.problem('failed');
    await this.acceptAs(session, tokens.accessToken, tokens);
  }

  /** Accepts as the person already signed in to this workspace here. */
  accept(): Promise<JoinView> {
    return this.step(['invite'], async (session, live) => {
      this.showInvite(session);
      const fixed = session.invite!.email;
      const shown = session.current;
      if (!shown) return;
      if (fixed && fixed.toLowerCase() !== shown.email.toLowerCase()) return this.problem('email-mismatch');
      const token = await this.held(session);
      if (!live()) return;
      if (!token) {
        session.current = null;
        return this.showInvite(session, 'failed');
      }
      // Another window may have signed in since: nobody is joined as a person not shown.
      const email = shownText(token.user.email, MAX_EMAIL);
      if (email !== shown.email) {
        session.current = email ? { name: shownText(token.user.name, MAX_NAME) ?? email, email } : null;
        return this.showInvite(session, 'account-changed');
      }
      await this.acceptAs(session, token.accessToken);
    });
  }

  /** Saves what has been accepted, after that failed. */
  save(): Promise<JoinView> {
    return this.step(['save'], async (session) => {
      const { projectId, tokens } = session.accepted!;
      await this.finish(session, projectId, tokens);
    });
  }

  /** Accepts the invite with this access token. `tokens`: a sign-in made for this, kept only if it works. */
  private async acceptAs(session: Session, accessToken: string, tokens?: DirectTokens & { user: DesktopServerUser }): Promise<void> {
    this.accepting = true;
    const before = session.used ? [] : ((await this.projects(session, accessToken)) ?? []);
    const reply = session.used
      ? null
      : await this.send(session, `/api/invites/${encodeURIComponent(session.link.token)}/accept`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${accessToken}` },
          body: '{}',
        });
    // A used link, perhaps by this person before an answer was lost: with a project here, they are in.
    if (reply?.body?.error === 'invite_already_accepted' || session.used) {
      const projects = await this.projects(session, accessToken);
      session.used = true;
      if (projects?.length) {
        // Which project the link was for is known only by its name: any other is not opened for it.
        const named = projects.filter((p) => p.name.trim() === session.invite!.project);
        session.invite = { ...session.invite!, project: named.length ? session.invite!.project : null };
        return this.finish(session, named.length === 1 ? named[0]!.id : null, tokens);
      }
      if (tokens) await this.servers.endTrialSession(session.trial!, tokens.refreshToken);
      if (projects) return this.problem('no-project');
      // No list came: that is not being on no project.
      this.showInvite(session);
      return this.problem('unreachable');
    }
    // Someone on the project already has nothing to accept, and is let in.
    if (!reply || (reply.status !== 200 && reply.body?.error !== 'already_member')) {
      if (tokens) await this.servers.endTrialSession(session.trial!, tokens.refreshToken);
      if (!reply) return this.problem('unreachable');
      // The sign-in step is over either way: back to the invite, where it can be done again.
      this.showInvite(session);
      return this.problem(this.refusal(reply));
    }
    const after = (await this.projects(session, accessToken)) ?? [];
    await this.finish(session, pick(after, before, session.invite!.project), tokens);
  }

  /** Null when no list came: no answer, an error, or something else. */
  private async projects(session: Session, accessToken: string): Promise<{ id: string; name: string }[] | null> {
    const reply = await this.send(
      session,
      '/api/sessions',
      { headers: { accept: 'application/json', authorization: `Bearer ${accessToken}` } },
      SESSIONS_BYTES,
    );
    const list = reply?.body?.projects;
    if (reply?.status !== 200 || !Array.isArray(list)) return null;
    return list.filter((p): p is { id: string; name: string } => !!p && typeof p.id === 'string' && typeof p.name === 'string');
  }

  private async finish(session: Session, projectId: string | null, tokens?: DirectTokens & { user: DesktopServerUser }): Promise<void> {
    // From here the person is in on the server: a failure to save must not lose that.
    this.accepting = true;
    session.accepted = { projectId, ...(tokens ? { tokens } : {}) };
    const { computer, invite } = session;
    let origin: string;
    try {
      ({ origin } = await session.trial!.keep({ name: session.name ?? null, ...(tokens ? { tokens } : {}) }));
    } catch (err) {
      // Signed out or removed meanwhile, which ended the session: trying again saves no sign-in.
      if (err instanceof SignInClosed) session.accepted = { projectId };
      this.view = { step: 'save', computer, project: invite!.project, problem: 'not-saved' };
      return;
    }
    this.session = null;
    this.finished = null;
    this.view = {
      step: 'done',
      computer,
      project: invite!.project,
      projectId,
      server: `host:${session.link.hostId}`,
      reload: !this.servers.mayConnect(origin),
    };
  }
}

function isUser(value: unknown): value is DesktopServerUser {
  const u = value as Record<string, unknown> | null;
  return !!u && typeof u.id === 'string' && !!u.id && typeof u.email === 'string' && typeof u.name === 'string' && (u.role === 'user' || u.role === 'admin') && typeof u.isAdmin === 'boolean';
}

function tokensOf(body: Record<string, unknown> | null): (DirectTokens & { user: DesktopServerUser }) | null {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, user } = body ?? {};
  if (typeof accessToken !== 'string' || !accessToken || typeof refreshToken !== 'string' || !refreshToken || !isUser(user)) return null;
  return { accessToken, refreshToken, expiresIn: typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : 900, user };
}

/** The project joined: the one that is new, else the only one with the invite's project name. */
export function pick(after: readonly { id: string; name: string }[], before: readonly { id: string }[], name: string | null): string | null {
  const had = new Set(before.map((p) => p.id));
  const fresh = after.filter((p) => !had.has(p.id));
  if (fresh.length === 1) return fresh[0]!.id;
  const named = after.filter((p) => p.name.trim() === name);
  return named.length === 1 ? named[0]!.id : null;
}
