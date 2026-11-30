// The server's overview and project views: their tabs, what comes to the front as they close or
// go, and what the overview says about each project. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DocumentSummary, RevisionSummary } from './documentsApi.ts';
import { movedFocus, readEach, summarizeDocuments } from './projectSummaries.ts';
import { NO_UNSENT_WORK, signOutAllowed, viewTitle } from './serverText.ts';
import { localViewStore, mergeViews, parseViews, serializeViews, viewsOfProjects } from './serverViewsStore.ts';
import {
  afterViewGone,
  closeView,
  frontView,
  leaveView,
  NO_SERVER_VIEWS,
  OVERVIEW,
  projectView,
  recentView,
  showView,
  tabAfterClosing,
  tabAlong,
  viewKey,
  type PaneTab,
  type ServerViewTabs,
} from './serverViews.ts';

const WHARF = projectView('wharf');
const FERRY = projectView('ferry');

const withTabs = (...views: Parameters<typeof showView>[1][]): ServerViewTabs => views.reduce(showView, NO_SERVER_VIEWS);
const keys = (views: ServerViewTabs) => views.tabs.map(viewKey);
/** A tab as its key. */
const named = (tab: PaneTab | null) => (tab === null ? null : tab.kind === 'view' ? viewKey(tab.view) : tab.id);

test('each view has one tab, in the order first shown, and showing it again only brings it to the front', () => {
  const views = withTabs(OVERVIEW, WHARF, FERRY, WHARF);
  assert.deepEqual(keys(views), ['view:projects', 'view:project:wharf', 'view:project:ferry']);
  assert.deepEqual(frontView(views), WHARF);
  assert.equal(showView(views, WHARF), views, 'unchanged while it is in front');
});

test('a document taking the front keeps the tabs, and the view in front last is the one to go back to', () => {
  const left = leaveView(withTabs(OVERVIEW, WHARF, FERRY, WHARF));
  assert.equal(frontView(left), null);
  assert.equal(left.tabs.length, 3);
  assert.deepEqual(recentView(left), WHARF);
  assert.equal(leaveView(left), left);
  assert.equal(recentView(NO_SERVER_VIEWS), null);
});

test('closing a view tab', () => {
  const views = withTabs(OVERVIEW, WHARF, FERRY, WHARF);
  const behind = closeView(views, viewKey(OVERVIEW));
  assert.deepEqual(frontView(behind), WHARF, 'another one closing leaves the front alone');
  const front = closeView(views, viewKey(WHARF));
  assert.equal(front.front, null);
  assert.deepEqual(recentView(front), FERRY, 'the tab that took its place');
  assert.deepEqual(recentView(closeView(withTabs(OVERVIEW, WHARF), viewKey(WHARF))), OVERVIEW, 'or the one before the last');
  assert.deepEqual(closeView(withTabs(OVERVIEW), viewKey(OVERVIEW)), NO_SERVER_VIEWS);
  assert.equal(closeView(views, 'view:project:gone'), views);
});

test('closing the view in front goes to the tab that takes its place in the row, views then documents', () => {
  const views = withTabs(OVERVIEW, WHARF);
  const documents = ['a.pdf', 'b.pdf'];
  assert.equal(named(tabAfterClosing(views, documents, viewKey(OVERVIEW))), 'view:project:wharf');
  assert.equal(named(tabAfterClosing(views, documents, viewKey(WHARF))), 'a.pdf');
  assert.equal(named(tabAfterClosing(views, [], viewKey(WHARF))), 'view:projects');
  assert.equal(tabAfterClosing(withTabs(OVERVIEW), [], viewKey(OVERVIEW)), null);
  assert.equal(tabAfterClosing(views, documents, 'view:project:gone'), null);
});

test('Next and Previous Document go along the whole row and wrap', () => {
  const views = withTabs(OVERVIEW, WHARF);
  const documents = ['a.pdf'];
  assert.equal(named(tabAlong(views, documents, viewKey(OVERVIEW), 1)), 'view:project:wharf');
  assert.equal(named(tabAlong(views, documents, viewKey(WHARF), 1)), 'a.pdf');
  assert.equal(named(tabAlong(views, documents, 'a.pdf', 1)), 'view:projects');
  assert.equal(named(tabAlong(views, documents, viewKey(OVERVIEW), -1)), 'a.pdf');
  assert.equal(tabAlong(withTabs(OVERVIEW), [], viewKey(OVERVIEW), 1), null);
  assert.equal(tabAlong(views, documents, 'elsewhere.pdf', 1), null);
});

test('a view that goes with nothing chosen gives the pane its documents back', () => {
  assert.deepEqual(afterViewGone('a.pdf', ['a.pdf', 'b.pdf'], []), { kind: 'document', id: 'a.pdf' });
  assert.deepEqual(afterViewGone('closed.pdf', ['a.pdf', 'b.pdf'], []), { kind: 'document', id: 'b.pdf' });
  assert.deepEqual(afterViewGone(null, [], ['right.pdf']), { kind: 'unsplit' });
  assert.equal(afterViewGone('a.pdf', [], []), null);
});

test('a project view is named from the signed-in person’s list, and not without it', () => {
  const projects = [{ id: 'wharf', name: 'Wharf Pavilion', number: null, createdAt: '2026-01-05T00:00:00Z' }];
  assert.equal(viewTitle(WHARF, projects), 'Wharf Pavilion');
  assert.equal(viewTitle(WHARF, undefined), 'Project');
  assert.equal(viewTitle(FERRY, projects), 'Project');
  assert.equal(viewTitle(OVERVIEW, undefined), 'All projects');
});

const revision = (createdAt: string | null): RevisionSummary => ({
  id: createdAt ?? 'undated',
  label: '1',
  fileSize: 1,
  pageCount: 1,
  processingStatus: 'ready',
  processingError: null,
  createdAt,
});
const document = (id: string, ...revisions: RevisionSummary[]): DocumentSummary => ({ id, number: id, title: id, revisions });

test('a project summary counts documents and finds the newest revision', () => {
  assert.deepEqual(summarizeDocuments([]), { documents: 0, latestRevisionAt: null });
  assert.deepEqual(
    summarizeDocuments([
      document('S-101', revision('2026-03-02T09:00:00Z'), revision(null)),
      document('S-102', revision('2026-03-09T09:00:00Z'), revision('2026-02-01T09:00:00Z')),
      document('S-103'),
    ]),
    { documents: 3, latestRevisionAt: '2026-03-09T09:00:00Z' },
  );
});

test('summaries are read a few at a time, one failing does not stop the rest', async () => {
  let reading = 0;
  let most = 0;
  const answers = new Map<string, string | null>();
  await readEach(
    ['a', 'b', 'c', 'd', 'e'],
    2,
    async (id) => {
      most = Math.max(most, ++reading);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reading -= 1;
      if (id === 'b') throw new Error('refused');
      return id.toUpperCase();
    },
    (id, answer) => answers.set(id, answer),
    () => true,
  );
  assert.equal(most, 2);
  assert.deepEqual(Object.fromEntries(answers), { a: 'A', b: null, c: 'C', d: 'D', e: 'E' });
});

test('nothing more is read or handed over once the reading is not wanted', async () => {
  let wanted = true;
  const asked: string[] = [];
  const answered: string[] = [];
  await readEach(
    ['a', 'b', 'c'],
    1,
    async (id) => {
      asked.push(id);
      if (id === 'b') wanted = false;
      return id;
    },
    (id) => answered.push(id),
    () => wanted,
  );
  assert.deepEqual(asked, ['a', 'b']);
  assert.deepEqual(answered, ['a']);
});

test('arrow keys, Home and End move between projects without wrapping', () => {
  assert.equal(movedFocus('ArrowDown', 0, 3), 1);
  assert.equal(movedFocus('ArrowRight', 2, 3), 2);
  assert.equal(movedFocus('ArrowUp', 0, 3), 0);
  assert.equal(movedFocus('ArrowLeft', 2, 3), 1);
  assert.equal(movedFocus('Home', 2, 3), 0);
  assert.equal(movedFocus('End', 0, 3), 2);
  assert.equal(movedFocus('Enter', 0, 3), null);
});

test('view tabs are kept as text and read back in order, with the one in front', () => {
  const views = withTabs(OVERVIEW, WHARF, FERRY, OVERVIEW);
  const back = parseViews(serializeViews(views));
  assert.deepEqual(keys(back!), ['view:projects', 'view:project:wharf', 'view:project:ferry']);
  assert.equal(back!.front, 'view:projects');
  assert.equal(parseViews(serializeViews(leaveView(views)))!.front, null);
});

test('kept text that cannot be read, or holds no tab, brings back nothing', () => {
  for (const text of [null, '', 'nope', '[]', '{"v":2,"tabs":[{"kind":"projects"}]}', '{"v":1,"tabs":[]}', '{"v":1,"tabs":[{"kind":"project"},{"kind":"x"},null,{"kind":"project","projectId":5}]}']) {
    assert.equal(parseViews(text), null, String(text));
  }
  const odd = parseViews('{"v":1,"tabs":[{"kind":"projects"},{"kind":"projects"},{"kind":"project","projectId":"a"}],"front":"view:project:gone"}')!;
  assert.deepEqual(keys(odd), ['view:projects', 'view:project:a'], 'duplicates and bad entries are skipped');
  assert.equal(odd.front, null, 'a front that is not a tab is dropped');
});

test('projects the person cannot see or open are dropped from kept view tabs', () => {
  const views = showView(withTabs(OVERVIEW, WHARF, FERRY), WHARF);
  const kept = viewsOfProjects(views, [
    { id: 'ferry', role: 'viewer' },
    { id: 'other', role: 'admin' },
  ]);
  assert.deepEqual(keys(kept), ['view:projects', 'view:project:ferry']);
  assert.equal(kept.front, null, 'its project is gone, so nothing is in front');
  assert.equal(viewsOfProjects(views, [{ id: 'wharf', role: 'viewer' }, { id: 'ferry', role: null }]).tabs.length, 2, 'listed but not a member');
  assert.deepEqual(viewsOfProjects(withTabs(WHARF), []), NO_SERVER_VIEWS);
  assert.equal(viewsOfProjects(views, [{ id: 'wharf', role: 'a' }, { id: 'ferry', role: 'a' }]), views);
});

test('what was opened while view tabs waited to come back is added after them', () => {
  const merged = mergeViews(withTabs(OVERVIEW, WHARF), withTabs(FERRY, OVERVIEW));
  assert.deepEqual(keys(merged), ['view:projects', 'view:project:wharf', 'view:project:ferry']);
  assert.equal(merged.front, 'view:projects');
  assert.equal(mergeViews(leaveView(withTabs(WHARF)), NO_SERVER_VIEWS).front, null);
});

test('with a document in front, the kept front view comes back behind it and is the one to return to', () => {
  const kept = withTabs(OVERVIEW, WHARF);
  const merged = mergeViews(kept, NO_SERVER_VIEWS, true);
  assert.deepEqual(keys(merged), ['view:projects', 'view:project:wharf']);
  assert.equal(merged.front, null, 'nothing covers the document');
  assert.equal(merged.recent, 'view:project:wharf', 'closing the document goes back to it');
  assert.equal(mergeViews(kept, withTabs(FERRY), true).front, 'view:project:ferry', 'a view opened since still wins');
  assert.equal(mergeViews(kept, NO_SERVER_VIEWS).front, 'view:project:wharf', 'with none in front, it comes back in front');
});

test("storage is keyed by server and person, and its failures are the caller's to catch", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  const here = localViewStore('https://a.example', storage);
  here.save('ada', 'x');
  assert.equal(here.load('ada'), 'x');
  assert.equal(here.load('ben'), null);
  assert.equal(localViewStore('https://b.example', storage).load('ada'), null);
  here.save('ada', null);
  assert.equal(here.load('ada'), null);
  const blocked = () => {
    throw new Error('blocked');
  };
  const broken = localViewStore('https://a.example', { getItem: blocked, setItem: blocked, removeItem: blocked });
  assert.throws(() => broken.load('ada'));
});

const unsent = (more: Partial<typeof NO_UNSENT_WORK>) => ({ ...NO_UNSENT_WORK, ...more });

test('signing out with changes not yet sent asks first, and says they are kept for the same person', () => {
  const asked: string[] = [];
  const answer = (yes: boolean) => (question: string) => {
    asked.push(question);
    return yes;
  };
  assert.equal(signOutAllowed(NO_UNSENT_WORK, 'Ada Admin', answer(false)), true, 'nothing unsent: no question');
  assert.deepEqual(asked, []);
  assert.equal(signOutAllowed(unsent({ changes: true }), 'Ada Admin', answer(false)), false, 'Cancel does nothing');
  assert.equal(signOutAllowed(unsent({ changes: true }), 'Ada Admin', answer(true)), true);
  assert.equal(asked.length, 2);
  assert.match(asked[0]!, /kept on this device/);
  assert.match(asked[0]!, /sent if Ada Admin signs in here again/);
});

test('changes kept in this window only are said to be, and a running upload is named', () => {
  const asked: string[] = [];
  const ask = (question: string) => (asked.push(question), true);
  signOutAllowed(unsent({ changes: true, onlyInWindow: true }), 'Ada Admin', ask);
  assert.match(asked[0]!, /kept in this window until it closes/);
  assert.doesNotMatch(asked[0]!, /on this device/);
  signOutAllowed(unsent({ upload: true }), 'Ada Admin', ask);
  assert.match(asked[1]!, /PDF is still being sent/);
  assert.doesNotMatch(asked[1]!, /changes have not been sent/);
  signOutAllowed(unsent({ changes: true, upload: true }), 'Ada Admin', ask);
  assert.match(asked[2]!, /changes have not been sent/);
  assert.match(asked[2]!, /PDF is still being sent/);
});
