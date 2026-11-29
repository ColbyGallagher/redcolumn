// The server's overview and project views: their tabs, what comes to the front as they close or
// go, and what the overview says about each project. Fictional data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DocumentSummary, RevisionSummary } from './documentsApi.ts';
import { movedFocus, readEach, summarizeDocuments } from './projectSummaries.ts';
import { viewTitle } from './serverText.ts';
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
