import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JoinFlow, type JoinServers, type JoinView } from './join.ts';
import { JoinPages, type JoinPage } from './joinPages.ts';
import type { JoinLinkResult } from './joinLink.ts';

const link = (name: string): JoinLinkResult => ({
  ok: true,
  link: { hostId: 'a'.repeat(43), addresses: [`${name}:8443`], token: 'token-token-token' },
});

/** Steps up to the confirmation contact nothing, so no server is needed. */
const servers = {} as JoinServers;

function page() {
  const sent: JoinView[] = [];
  const p = { sent, gone: false, send: (_channel: string, view: JoinView) => void sent.push(view), isDestroyed: () => p.gone };
  return p satisfies JoinPage;
}

const confirm = (computer: string): JoinView => ({ step: 'confirm', computer });

test('an opened link is shown in the window given, and in no other', async () => {
  const pages = new JoinPages(new JoinFlow(servers, 'pc'));
  const [first, second] = [page(), page()];
  assert.equal(pages.opened(link('studio-pc'), first), first);
  assert.deepEqual(first.sent, [confirm('studio-pc')]);
  assert.deepEqual(pages.state(second), { step: 'none' });
  assert.deepEqual(pages.state(first), confirm('studio-pc'));
  assert.deepEqual(await pages.run(second, (flow) => flow.cancel()), { step: 'none' });
  assert.deepEqual(pages.state(first), confirm('studio-pc'), 'another window cannot cancel it');
});

test('a second link never takes the place of the first', () => {
  const pages = new JoinPages(new JoinFlow(servers, 'pc'));
  const [first, second] = [page(), page()];
  pages.opened(link('studio-pc'), first);
  assert.equal(pages.opened(link('other-pc'), second), first);
  assert.deepEqual(first.sent.at(-1), confirm('studio-pc'));
  assert.deepEqual(second.sent, []);
  // Pasting in another window moves the join there, unchanged.
  assert.deepEqual(pages.read(second, 'redcolumn://join?nonsense'), confirm('studio-pc'));
  assert.deepEqual(pages.state(first), { step: 'none' });
});

test('closing the window drops the join, and a destroyed window is taken over', () => {
  const pages = new JoinPages(new JoinFlow(servers, 'pc'));
  const [first, second] = [page(), page()];
  pages.opened(link('studio-pc'), first);
  pages.closed(second);
  assert.deepEqual(pages.state(first), confirm('studio-pc'), 'another window closing changes nothing');
  first.gone = true;
  assert.deepEqual(pages.state(second), confirm('studio-pc'));
  pages.closed(second);
  assert.deepEqual(pages.state(second), { step: 'none' });
});

test('closing the window keeps a join that is finished and waits for its reload', () => {
  let cancelled = 0;
  const done: JoinView = { step: 'done', computer: 'Studio PC', project: null, projectId: null, server: 'host:x', reload: true };
  const pages = new JoinPages({ state: () => done, cancel: () => (cancelled++, done) } as unknown as JoinFlow);
  const [first, second] = [page(), page()];
  pages.state(first);
  pages.closed(first);
  assert.equal(cancelled, 0);
  assert.deepEqual(pages.state(second), done);
});
