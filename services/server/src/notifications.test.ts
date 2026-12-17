import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { buildServer, type ServerInstance } from './app.ts';
import { createLocalUser, createSession } from './auth.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createDb, createPool, type DbHandle } from './db.ts';
import { createLogger } from './logger.ts';
import { runMigrations } from './migrate.ts';
import { InMemoryNotificationSink } from './notifications.ts';
import { recordAndDispatchNotifications } from './notificationStore.ts';
import { runReleaseBatchJob, submitForCheck, type ReleaseBatchView } from './releaseStore.ts';
import {
  formatRfc5322Message,
  InMemoryEmailTransport,
  sendSmtpEmail,
  type EmailTransport,
} from './smtpMailer.ts';

const DATABASE_URL = process.env.DATABASE_URL?.trim();
const REQUIRE_POSTGRES = process.env.REQUIRE_POSTGRES_TESTS === '1';

if (!DATABASE_URL && REQUIRE_POSTGRES) {
  throw new Error('REQUIRE_POSTGRES_TESTS=1 is set but DATABASE_URL is not configured');
}

describe('SMTP config and zero-dep mailer', () => {
  const baseEnv = { DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/redcolumn' };

  it('disables SMTP cleanly when SMTP_HOST is unset', () => {
    const config = loadConfig(baseEnv);
    assert.equal(config.smtp, null);
  });

  it('parses SMTP_* env vars with sensible defaults and validation', () => {
    const startTls = loadConfig({
      ...baseEnv,
      SMTP_HOST: 'smtp.northbridge.example',
      SMTP_USER: 'mailer',
      SMTP_PASS: 'fictional-pass',
      SMTP_FROM: 'notifications@northbridge.example',
    });
    assert.deepEqual(startTls.smtp, {
      host: 'smtp.northbridge.example',
      port: 587,
      user: 'mailer',
      pass: 'fictional-pass',
      from: 'notifications@northbridge.example',
      secure: false,
    });

    const implicitTls = loadConfig({
      ...baseEnv,
      SMTP_HOST: 'smtp.northbridge.example',
      SMTP_PORT: '465',
    });
    assert.equal(implicitTls.smtp?.port, 465);
    assert.equal(implicitTls.smtp?.secure, true);
    assert.equal(implicitTls.smtp?.from, 'noreply@smtp.northbridge.example');

    assert.throws(
      () => loadConfig({ ...baseEnv, SMTP_HOST: 'bad host\r\n' }),
      ConfigError,
    );
    assert.throws(
      () => loadConfig({ ...baseEnv, SMTP_HOST: 'smtp.northbridge.example', SMTP_FROM: 'not-an-email' }),
      ConfigError,
    );
    for (const badFrom of [
      'Ada <ada@northbridge.example>',
      '<ada@northbridge.example>',
      'ada@northbridge.example>',
      'ada author@northbridge.example',
      'ada@northbridge.example\x00',
      'ada@northbridge.example\r\nBcc: x@example.test',
    ]) {
      assert.throws(
        () => loadConfig({ ...baseEnv, SMTP_HOST: 'smtp.northbridge.example', SMTP_FROM: badFrom }),
        ConfigError,
        `expected SMTP_FROM=${JSON.stringify(badFrom)} to fail`,
      );
    }
  });

  it('formats RFC 5322 messages with sanitized headers and dot-stuffed bodies', () => {
    const raw = formatRfc5322Message({
      from: 'redcolumn@northbridge.example',
      to: 'ada@northbridge.example',
      subject: 'Issue #1\r\nBcc: evil@example.test',
      text: 'Line 1\n.Leading dot\r.\rLine 3',
      date: new Date('2026-01-02T03:04:05.000Z'),
      messageId: '<msg-1@northbridge.example>',
    });
    assert.ok(raw.includes('Subject: Issue #1 Bcc: evil@example.test\r\n'));
    assert.ok(!raw.includes('\r\nBcc:'));
    assert.ok(raw.includes('\r\n..Leading dot\r\n..\r\nLine 3'));
    assert.equal(raw.includes('\r\n.\r\n'), false);
    assert.equal(/\r(?!\n)/.test(raw), false);
  });

  it('sends an email over plain TCP to a local mock SMTP server with AUTH PLAIN', async () => {
    const transcript: string[] = [];
    let dataBuffer = '';
    let inData = false;

    const server = net.createServer((socket) => {
      socket.write('220 mock.smtp.local ESMTP ready\r\n');
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf('\r\n.\r\n');
            if (endIdx === -1) return;
            dataBuffer += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            inData = false;
            socket.write('250 2.0.0 Queued\r\n');
            continue;
          }
          const idx = buf.indexOf('\r\n');
          if (idx === -1) return;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          transcript.push(line);
          if (line.startsWith('EHLO ')) {
            socket.write('250-mock.smtp.local\r\n250 AUTH PLAIN\r\n');
          } else if (line.startsWith('AUTH PLAIN ')) {
            socket.write('235 2.7.0 Authenticated\r\n');
          } else if (line.startsWith('MAIL FROM:')) {
            socket.write('250 2.1.0 OK\r\n');
          } else if (line.startsWith('RCPT TO:')) {
            socket.write('250 2.1.5 OK\r\n');
          } else if (line === 'DATA') {
            inData = true;
            socket.write('354 Start mail input\r\n');
          } else if (line === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
          } else {
            socket.write('500 Unrecognized\r\n');
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      await sendSmtpEmail(
        {
          host: '127.0.0.1',
          port: addr.port,
          user: 'smtp-user',
          pass: 'smtp-pass',
          from: 'redcolumn@northbridge.example',
          secure: false,
        },
        {
          to: 'ada@northbridge.example',
          subject: 'Issue #7 released',
          text: 'Issue #7: Verify slab thickness\n.Trailing check',
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    assert.ok(transcript.some((l) => l.startsWith('AUTH PLAIN ')));
    assert.ok(transcript.includes('MAIL FROM:<redcolumn@northbridge.example>'));
    assert.ok(transcript.includes('RCPT TO:<ada@northbridge.example>'));
    assert.ok(dataBuffer.includes('Subject: Issue #7 released'));
    assert.ok(dataBuffer.includes('..Trailing check'));
  });

  it('rejects within timeoutMs when the SMTP server stalls mid-conversation', async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      // Send initial greeting, then stall forever on EHLO.
      socket.write('220 stalling.smtp.local ESMTP ready\r\n');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    const startedAt = Date.now();
    try {
      await assert.rejects(
        () =>
          sendSmtpEmail(
            {
              host: '127.0.0.1',
              port: addr.port,
              user: null,
              pass: null,
              from: 'redcolumn@northbridge.example',
              secure: false,
            },
            {
              to: 'ada@northbridge.example',
              subject: 'Timeout test',
              text: 'Body',
            },
            { timeoutMs: 150 },
          ),
        /timed out/i,
      );
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 3000, `expected timeout rejection quickly, took ${elapsedMs}ms`);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recordAndDispatchNotifications isolates failing sink and email transport without throwing', async () => {
    const failingSink = {
      send() {
        throw new Error('sink down');
      },
    };
    const failingEmail: EmailTransport = {
      send() {
        return Promise.reject(new Error('smtp timeout'));
      },
    };
    await assert.doesNotReject(() =>
      recordAndDispatchNotifications(
        undefined,
        [{ userId: 'u-1', email: 'ada@northbridge.example' }],
        {
          projectId: 'p-1',
          scopeId: 's-1',
          laneId: 'l-1',
          kind: 'item_released',
          title: 'Issue #1 released',
          body: 'Issue #1: Clean text',
        },
        { sink: failingSink, emailTransport: failingEmail },
      ),
    );
  });
});

describe('in-app notifications and visibility-filtered email (Postgres 17)', { skip: !DATABASE_URL ? 'DATABASE_URL is not set' : false }, () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `rc_w26_${suffix}`;
  let adminPool: ReturnType<typeof createPool>;
  let handle: DbHandle;
  let server: ServerInstance;
  let baseUrl: string;
  let sink: InMemoryNotificationSink;
  let emails: InMemoryEmailTransport;

  let projectId: string;
  let scopeId: string;
  let laneA: string;
  let laneB: string;
  let gateAB: string;

  let authorId: string;
  let checkerId: string;
  let laneBUserId: string;

  let authorCookie: string;
  let checkerCookie: string;
  let laneBCookie: string;

  const CHECKER_CANARY_NAME = 'CANARY_CHECKER_NAME_ZETA';

  async function api(cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        cookie,
        origin: baseUrl,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function seedIssue(title: string): Promise<string> {
    const id = randomUUID();
    const record = {
      id,
      scopeId,
      number: null,
      title,
      markupIds: [],
      checked: false,
      owner: { userId: authorId, partyId: null, groupId: null },
      raisedBy: { userId: authorId, partyId: null, groupId: null },
      rev: 1,
      deleted: false,
      versions: {},
    };
    await handle.db
      .insertInto('issues')
      .values({
        id,
        project_id: projectId,
        scope_id: scopeId,
        origin_lane_id: laneA,
        number: null,
        title,
        owner_user_id: authorId,
        owner_party_id: null,
        owner_group_id: null,
        rev: 1,
        deleted: false,
        ticked: false,
        record_json: record,
        draft_visibility: 'private',
        checking_state: 'draft',
      })
      .execute();
    await handle.db
      .insertInto('item_draft_access')
      .values({
        item_kind: 'issue',
        item_id: id,
        version_rev: 1,
        subject_kind: 'user',
        subject_id: authorId,
      })
      .execute();
    return id;
  }

  async function waitForBatch(cookie: string, batchId: string): Promise<ReleaseBatchView> {
    for (let i = 0; i < 40; i++) {
      const res = await api(cookie, 'GET', `/api/projects/${projectId}/releases/batches/${batchId}`);
      assert.equal(res.status, 200);
      const batch = (await res.json()) as ReleaseBatchView;
      if (batch.status === 'completed' || batch.status === 'failed') return batch;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Release batch ${batchId} did not finish`);
  }

  before(async () => {
    adminPool = createPool(DATABASE_URL!);
    await adminPool.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${dbName}`;
    handle = createDb(url.toString());
    await runMigrations(handle.pool);

    sink = new InMemoryNotificationSink();
    emails = new InMemoryEmailTransport();

    const config = loadConfig({
      DATABASE_URL: url.toString(),
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'silent',
      COOKIE_SECURE: 'false',
      AUTO_MIGRATE: 'false',
    });
    server = buildServer({
      config,
      db: handle.db,
      pool: handle.pool,
      logger: createLogger('silent'),
      notifications: sink,
      emailTransport: emails,
    });
    baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });

    const author = await createLocalUser(handle.db, {
      email: 'author@northbridge.example',
      name: 'Ada Author',
      password: 'fictional-password-1',
    });
    const checker = await createLocalUser(handle.db, {
      email: 'checker@northbridge.example',
      name: CHECKER_CANARY_NAME,
      password: 'fictional-password-2',
    });
    const laneBUser = await createLocalUser(handle.db, {
      email: 'laneb@northbridge.example',
      name: 'Ben Receiver',
      password: 'fictional-password-3',
    });
    authorId = author.id;
    checkerId = checker.id;
    laneBUserId = laneBUser.id;

    const wsId = randomUUID();
    projectId = randomUUID();
    scopeId = randomUUID();
    laneA = randomUUID();
    laneB = randomUUID();
    gateAB = randomUUID();

    await handle.db.insertInto('workspaces').values({ id: wsId, name: 'Northbridge' }).execute();
    await handle.db
      .insertInto('projects')
      .values({ id: projectId, workspace_id: wsId, name: 'Bridge Review' })
      .execute();
    await handle.db
      .insertInto('project_members')
      .values([
        { project_id: projectId, user_id: authorId, party_id: null, role: 'reviewer', state: 'active' },
        { project_id: projectId, user_id: checkerId, party_id: null, role: 'project_admin', state: 'active' },
        { project_id: projectId, user_id: laneBUserId, party_id: null, role: 'reviewer', state: 'active' },
      ])
      .execute();
    await handle.db
      .insertInto('scopes')
      .values({
        id: scopeId,
        project_id: projectId,
        kind: 'review',
        name: 'Design Review',
        default_draft_visibility: 'private',
        numbering_mode: 'on_first_crossing',
      })
      .execute();
    await handle.db
      .insertInto('lanes')
      .values([
        { id: laneA, project_id: projectId, scope_id: scopeId, name: 'Consultants', position: 0 },
        { id: laneB, project_id: projectId, scope_id: scopeId, name: 'Contractor', position: 1 },
      ])
      .execute();
    await handle.db
      .insertInto('lane_members')
      .values([
        { lane_id: laneA, subject_kind: 'user', subject_id: authorId },
        { lane_id: laneA, subject_kind: 'user', subject_id: checkerId },
        { lane_id: laneB, subject_kind: 'user', subject_id: laneBUserId },
      ])
      .execute();
    await handle.db
      .insertInto('gates')
      .values({
        id: gateAB,
        scope_id: scopeId,
        from_lane_id: laneA,
        name: 'Release to Contractor',
        item_kinds: ['comment', 'response', 'status'],
        requires_check: true,
        checker_can_approve: true,
        checker_can_add_notes: true,
        checker_can_return: true,
        checker_can_edit_wording: true,
        checker_can_delete: true,
      })
      .execute();
    await handle.db.insertInto('gate_targets').values({ gate_id: gateAB, to_lane_id: laneB }).execute();
    await handle.db
      .insertInto('gate_checkers')
      .values({ gate_id: gateAB, subject_kind: 'user', subject_id: checkerId })
      .execute();

    const sAuthor = await createSession(handle.db, authorId, 3600_000);
    const sChecker = await createSession(handle.db, checkerId, 3600_000);
    const sLaneB = await createSession(handle.db, laneBUserId, 3600_000);
    authorCookie = `rc_session=${sAuthor.token}`;
    checkerCookie = `rc_session=${sChecker.token}`;
    laneBCookie = `rc_session=${sLaneB.token}`;
  });

  after(async () => {
    await server?.app.close();
    await handle?.close();
    if (adminPool) {
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
  });

  it('canary scan: Lane B notifications and emails contain zero draft, return-note, v1, or checker-name leaks', async () => {
    const CANARY_DRAFT = 'CANARY_DRAFT_V1_SECRET';
    const CANARY_RETURN_NOTE = 'CANARY_RETURN_NOTE_PRIVATE';
    const CANARY_EDIT_NOTE = 'CANARY_EDIT_NOTE_INTERNAL';
    const CLEAN_RELEASED_TITLE = 'Beam clearance at grid B4 needs confirmation';

    const issueId = await seedIssue(CANARY_DRAFT);

    // 1. Author submits draft -> Checker is notified, Lane B is NOT.
    const submit1 = await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      scopeId,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(submit1.status, 200);

    const checkerNotifsRes = await api(checkerCookie, 'GET', '/api/notifications');
    assert.equal(checkerNotifsRes.status, 200);
    assert.equal(checkerNotifsRes.headers.get('cache-control'), 'no-store');
    const checkerNotifs = (await checkerNotifsRes.json()) as { notifications: { kind: string; itemId: string }[]; unreadCount: number };
    assert.ok(checkerNotifs.notifications.some((n) => n.kind === 'item_submitted' && n.itemId === issueId));

    const laneBBeforeRelease = (await (await api(laneBCookie, 'GET', '/api/notifications')).json()) as {
      notifications: unknown[];
      unreadCount: number;
    };
    assert.equal(laneBBeforeRelease.notifications.length, 0);
    assert.equal(emails.forRecipient('laneb@northbridge.example').length, 0);

    // 2. Checker returns with canary note -> Author is notified, Lane B is NOT.
    const retRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/return`, {
      scopeId,
      note: CANARY_RETURN_NOTE,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(retRes.status, 200);

    // 3. Author re-submits, Checker edits from CANARY_DRAFT -> CLEAN_RELEASED_TITLE with CANARY_EDIT_NOTE.
    const submit2 = await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      scopeId,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(submit2.status, 200);

    const editRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/edit`, {
      scopeId,
      itemKind: 'issue',
      itemId: issueId,
      patch: { title: CLEAN_RELEASED_TITLE },
      note: CANARY_EDIT_NOTE,
    });
    assert.equal(editRes.status, 200);

    // Author received both item_returned and checker_edited notifications.
    const authorNotifs = (await (await api(authorCookie, 'GET', '/api/notifications')).json()) as {
      notifications: { kind: string; itemId: string }[];
      unreadCount: number;
    };
    assert.ok(authorNotifs.notifications.some((n) => n.kind === 'item_returned' && n.itemId === issueId));
    assert.ok(authorNotifs.notifications.some((n) => n.kind === 'checker_edited' && n.itemId === issueId));

    // 4. Checker approves and releases v2 to Lane B.
    const approveRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      scopeId,
      gateId: gateAB,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(approveRes.status, 200);

    const batchId = `batch-${randomUUID().slice(0, 8)}`;
    const relRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/releases`, {
      batchId,
      scopeId,
      gateId: gateAB,
      targetLaneIds: [laneB],
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(relRes.status, 202);
    const completed = await waitForBatch(checkerCookie, batchId);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.results[0]?.ok, true);

    // 5. Scan EVERY byte of Lane B's GET /api/notifications AND captured outbound emails.
    const laneBRes = await api(laneBCookie, 'GET', '/api/notifications');
    assert.equal(laneBRes.status, 200);
    const laneBRawJson = await laneBRes.text();
    const laneBEmailsRaw = JSON.stringify(emails.forRecipient('laneb@northbridge.example'));

    const canaries = [CANARY_DRAFT, CANARY_RETURN_NOTE, CANARY_EDIT_NOTE, CHECKER_CANARY_NAME];
    for (const canary of canaries) {
      assert.equal(laneBRawJson.includes(canary), false, `Lane B API notification leaked ${canary}`);
      assert.equal(laneBEmailsRaw.includes(canary), false, `Lane B outbound email leaked ${canary}`);
    }

    assert.ok(laneBRawJson.includes('Issue #1'), 'Lane B notification should include the assigned issue number');
    assert.ok(laneBRawJson.includes(CLEAN_RELEASED_TITLE), 'Lane B notification should include the clean released summary');
    assert.ok(laneBEmailsRaw.includes('Issue #1'), 'Lane B email should include the assigned issue number');
    assert.ok(laneBEmailsRaw.includes(CLEAN_RELEASED_TITLE), 'Lane B email should include the clean released summary');
  });

  it('notifies author on checker_deleted without notifying other lanes', async () => {
    const issueId = await seedIssue('Duplicate draft to delete');
    const submitRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
      scopeId,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(submitRes.status, 200);

    const laneBBefore = emails.forRecipient('laneb@northbridge.example').length;
    const delRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/delete`, {
      scopeId,
      itemKind: 'issue',
      itemId: issueId,
      note: 'Duplicate of Issue #1',
    });
    assert.equal(delRes.status, 200);

    const authorNotifs = (await (await api(authorCookie, 'GET', '/api/notifications')).json()) as {
      notifications: { kind: string; itemId: string }[];
    };
    assert.ok(authorNotifs.notifications.some((n) => n.kind === 'checker_deleted' && n.itemId === issueId));
    assert.equal(emails.forRecipient('laneb@northbridge.example').length, laneBBefore);
  });

  it('does not notify or email an author removed from originLaneId even while still in the project on another lane', async () => {
    const returnIssueId = await seedIssue('Draft to return after lane removal');
    const editIssueId = await seedIssue('Draft to edit after lane removal');
    const deleteIssueId = await seedIssue('Draft to delete after lane removal');
    const targetIds = [returnIssueId, editIssueId, deleteIssueId];

    for (const id of targetIds) {
      const subRes = await api(authorCookie, 'POST', `/api/projects/${projectId}/checking/submit`, {
        scopeId,
        items: [{ kind: 'issue', id }],
      });
      assert.equal(subRes.status, 200);
    }

    // Move author out of origin lane (laneA) and onto another lane (laneB) in the same project.
    await handle.db
      .deleteFrom('lane_members')
      .where('lane_id', '=', laneA)
      .where('subject_kind', '=', 'user')
      .where('subject_id', '=', authorId)
      .execute();
    await handle.db
      .insertInto('lane_members')
      .values({ lane_id: laneB, subject_kind: 'user', subject_id: authorId })
      .execute();

    const authorEmailsBefore = emails.forRecipient('author@northbridge.example').length;

    try {
      const retRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/return`, {
        scopeId,
        note: 'Private lane A return note',
        items: [{ kind: 'issue', id: returnIssueId }],
      });
      assert.equal(retRes.status, 200);

      const editRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/edit`, {
        scopeId,
        itemKind: 'issue',
        itemId: editIssueId,
        patch: { title: 'Edited wording in lane A' },
        note: 'Private lane A edit note',
      });
      assert.equal(editRes.status, 200);

      const delRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/delete`, {
        scopeId,
        itemKind: 'issue',
        itemId: deleteIssueId,
        note: 'Private lane A delete note',
      });
      assert.equal(delRes.status, 200);

      // Verify neither in-app DB rows nor outbound emails were produced for the removed author.
      const dbRows = await handle.db
        .selectFrom('user_notifications')
        .select(['id', 'kind', 'item_id'])
        .where('recipient_user_id', '=', authorId)
        .where('item_id', 'in', targetIds)
        .execute();
      assert.equal(dbRows.length, 0);
      assert.equal(emails.forRecipient('author@northbridge.example').length, authorEmailsBefore);
    } finally {
      await handle.db
        .deleteFrom('lane_members')
        .where('lane_id', '=', laneB)
        .where('subject_kind', '=', 'user')
        .where('subject_id', '=', authorId)
        .execute();
      await handle.db
        .insertInto('lane_members')
        .values({ lane_id: laneA, subject_kind: 'user', subject_id: authorId })
        .execute();
    }
  });

  it('prevents cross-user IDOR on mark-read and supports mark-read & mark-all-read', async () => {
    const authorBefore = (await (await api(authorCookie, 'GET', '/api/notifications')).json()) as {
      notifications: { id: string; readAt: string | null }[];
      unreadCount: number;
    };
    assert.ok(authorBefore.unreadCount >= 2);
    const targetId = authorBefore.notifications[0]!.id;

    // Cross-user IDOR: Lane B user cannot mark Author's notification read.
    const idorRes = await api(laneBCookie, 'POST', `/api/notifications/${targetId}/read`);
    assert.equal(idorRes.status, 404);

    // Author's unread count is untouched.
    const authorStill = (await (await api(authorCookie, 'GET', '/api/notifications')).json()) as {
      unreadCount: number;
    };
    assert.equal(authorStill.unreadCount, authorBefore.unreadCount);

    // Author marks one read -> unreadCount decrements by 1.
    const readOne = await api(authorCookie, 'POST', `/api/notifications/${targetId}/read`);
    assert.equal(readOne.status, 200);
    const afterOne = (await (await api(authorCookie, 'GET', '/api/notifications?unreadOnly=true')).json()) as {
      notifications: { id: string }[];
      unreadCount: number;
    };
    assert.equal(afterOne.unreadCount, authorBefore.unreadCount - 1);
    assert.equal(afterOne.notifications.some((n) => n.id === targetId), false);

    // Author marks all read -> unreadCount hits 0.
    const readAll = await api(authorCookie, 'POST', '/api/notifications/read-all');
    assert.equal(readAll.status, 200);
    const afterAll = (await (await api(authorCookie, 'GET', '/api/notifications')).json()) as {
      unreadCount: number;
    };
    assert.equal(afterAll.unreadCount, 0);
  });

  it('immediately hides notifications when a user is removed from a lane or project', async () => {
    const beforeRemove = (await (await api(laneBCookie, 'GET', '/api/notifications')).json()) as {
      notifications: { id: string; laneId: string | null }[];
      unreadCount: number;
    };
    assert.ok(beforeRemove.notifications.length >= 1);
    assert.ok(beforeRemove.unreadCount >= 1);

    // Remove Lane B user from Lane B -> lane-scoped notifications disappear immediately.
    await handle.db
      .deleteFrom('lane_members')
      .where('lane_id', '=', laneB)
      .where('subject_kind', '=', 'user')
      .where('subject_id', '=', laneBUserId)
      .execute();

    const afterLaneRemove = (await (await api(laneBCookie, 'GET', '/api/notifications')).json()) as {
      notifications: unknown[];
      unreadCount: number;
    };
    assert.equal(afterLaneRemove.notifications.length, 0);
    assert.equal(afterLaneRemove.unreadCount, 0);

    // Restore lane membership, then remove project membership -> notifications disappear immediately.
    await handle.db
      .insertInto('lane_members')
      .values({ lane_id: laneB, subject_kind: 'user', subject_id: laneBUserId })
      .execute();
    const restored = (await (await api(laneBCookie, 'GET', '/api/notifications')).json()) as {
      notifications: unknown[];
    };
    assert.ok(restored.notifications.length >= 1);

    await handle.db
      .updateTable('project_members')
      .set({ state: 'removed' })
      .where('project_id', '=', projectId)
      .where('user_id', '=', laneBUserId)
      .execute();

    const afterProjectRemove = (await (await api(laneBCookie, 'GET', '/api/notifications')).json()) as {
      notifications: unknown[];
      unreadCount: number;
    };
    assert.equal(afterProjectRemove.notifications.length, 0);
    assert.equal(afterProjectRemove.unreadCount, 0);

    // Restore membership for subsequent tests.
    await handle.db
      .updateTable('project_members')
      .set({ state: 'active' })
      .where('project_id', '=', projectId)
      .where('user_id', '=', laneBUserId)
      .execute();
  });

  it('failing email transport never fails submitForCheck or runReleaseBatchJob', async () => {
    const brokenEmail: EmailTransport = {
      send() {
        return Promise.reject(new Error('SMTP 421 unavailable'));
      },
    };
    const issueId = await seedIssue('Resilient release test item');

    const submitOutcome = await submitForCheck(handle.db, {
      projectId,
      scopeId,
      actorUserId: authorId,
      items: [{ kind: 'issue', id: issueId }],
      notifications: { emailTransport: brokenEmail },
    });
    assert.equal(submitOutcome.ok, true);
    assert.equal(submitOutcome.results[0]?.ok, true);

    const approveRes = await api(checkerCookie, 'POST', `/api/projects/${projectId}/checking/approve`, {
      scopeId,
      gateId: gateAB,
      items: [{ kind: 'issue', id: issueId }],
    });
    assert.equal(approveRes.status, 200);

    const batchId = `resilient-${randomUUID().slice(0, 8)}`;
    await handle.db
      .insertInto('release_batches')
      .values({
        id: batchId,
        project_id: projectId,
        scope_id: scopeId,
        gate_id: gateAB,
        actor_user_id: checkerId,
        target_lane_ids: [laneB],
        status: 'queued',
        request_hash: 'h',
      })
      .execute();

    await assert.doesNotReject(() =>
      runReleaseBatchJob(
        { db: handle.db, notifications: { emailTransport: brokenEmail } },
        {
          batchId,
          projectId,
          scopeId,
          gateId: gateAB,
          actorUserId: checkerId,
          targetLaneIds: [laneB],
          items: [{ kind: 'issue', id: issueId }],
        },
      ),
    );

    const row = await handle.db
      .selectFrom('release_batches')
      .select(['status'])
      .where('project_id', '=', projectId)
      .where('actor_user_id', '=', checkerId)
      .where('id', '=', batchId)
      .executeTakeFirstOrThrow();
    assert.equal(row.status, 'completed');
  });
});
