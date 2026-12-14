import { msg } from '@nb/i18n';
import { DriveAuthError } from '../drive/DriveApi';
import { OneDrive, microsoftUser, microsoftUserRestored, parseOneDriveInvite, signInWithMicrosoft } from '../drive/onedrive';
import { Project, type ProjectDrive, type ProjectOptions } from './Project';
import { forgetProject, rememberProject } from './local';
import { desktop } from '../../desktop/host';
import { FolderDrive, isLocalFolderId } from '../drive/folder';
import { newProjectKey, parseProjectKey, projectKey, rememberProjectKey, SealedDrive } from '../crypto/sealedDrive';
import { isSharePointId, rememberSharePointLibrary, SharePointDrive, type SharePointLibrary } from '../drive/sharepoint';
import type { DropboxDrive } from '../drive/dropboxDrive';
import { dropboxUser, isDropboxId, parseDropboxLink, signInWithDropbox } from '../drive/dropbox';
import type { Person } from './model';

/**
 * The Projects open in this browser. Kept outside React so they survive switching side panels,
 * and polled while anything is watching.
 */

const POLL_MS = 15_000;

let shared: ProjectDrive | null = null;
// OneDrive implements `remove`, which Projects need.
const drive = (): ProjectDrive => (shared ??= new OneDrive() as ProjectDrive);
/** A Project's drive: sealed with its key when it is an encrypted Project (refusing sealed files without one). */
const driveFor = (key: string | null, base: ProjectDrive = drive()): ProjectDrive => new SealedDrive(base, key) as ProjectDrive;

/**
 * Projects on a folder this computer syncs: no sign-in, and a check-out counts once it has been on
 * disk for a while with no earlier claim seen, since a sync client takes seconds to minutes to
 * bring others' claims in (docs/SECURITY-HARDENING.md, E3).
 */
export const LOCAL_LOCK_SETTLE_MS = 30_000;
const localOpts: ProjectOptions = { authorize: async () => {}, lockSettleMs: LOCAL_LOCK_SETTLE_MS };

/** Whether Projects can use a folder on this computer (the desktop app only). */
export const localFoldersAvailable = () => !!desktop()?.folder;

/** Makes a Project in a folder the person picks (their sync client shares it). Null if they cancel. */
export async function createLocalProject(name: string, me: string, encrypt = false): Promise<Project | null> {
  const parent = await desktop()?.folder.pick('create');
  if (!parent) return null;
  const key = encrypt ? newProjectKey() : null;
  const project = await Project.create(driveFor(key, new FolderDrive(parent.id) as ProjectDrive), name, person(me), localOpts);
  if (key) rememberProjectKey(project.id, key);
  track(project);
  setProjectView(project.id);
  return project;
}

/** Opens a Project folder the person picks on this computer. Null if they cancel. */
export async function openLocalProject(me: string): Promise<Project | null> {
  const picked = await desktop()?.folder.pick('open');
  return picked ? openProject(picked.id, me, true) : null;
}

const opts: ProjectOptions = { authorize: async () => void (await signInWithMicrosoft()) };

/** The Dropbox drive, whose code loads with the first Dropbox Project. */
let sharedDropbox: Promise<DropboxDrive> | null = null;
const dropbox = (): Promise<DropboxDrive> => (sharedDropbox ??= import('../drive/dropboxDrive').then(
    (m) => new m.DropboxDrive(),
    (err: unknown) => {
      sharedDropbox = null;
      throw err;
    },
  ));
const dropboxOpts: ProjectOptions = { authorize: async () => void (await signInWithDropbox()) };

const open = new Map<string, { project: Project; off: () => void }>();
const listeners = new Set<() => void>();
let version = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function changed() {
  version++;
  for (const l of listeners) l();
}

/**
 * Who this person is on a Project: the email they signed in with (Microsoft's, or Dropbox's for a
 * Dropbox Project), which everyone on it can recognise (the app's own author name, often just "Me",
 * only when the email is unknown).
 */
function person(name: string, provider: 'microsoft' | 'dropbox' = 'microsoft'): Person {
  const email = (provider === 'dropbox' ? dropboxUser()?.email : microsoftUser()?.email) ?? null;
  return { name: email ?? name, email };
}

/** The author name for markups on a Project's files: the same as the Project knows this person by. */
export const projectAuthor = (name: string) => person(name).name;

function track(project: Project) {
  open.get(project.id)?.off();
  const off = project.subscribe(changed);
  open.set(project.id, { project, off });
  rememberProject({ id: project.id, name: project.getSnapshot().manifest.name });
  changed();
  for (const l of openedListeners) l(project);
}

const openedListeners = new Set<(project: Project) => void>();

/** Calls `listener` with each Project as it opens here (without polling, unlike `subscribeProjects`). */
export function onProjectOpened(listener: (project: Project) => void): () => void {
  openedListeners.add(listener);
  return () => openedListeners.delete(listener);
}

/** Which Project and folder the panel shows, kept so switching panels does not lose the place. */
let view: { projectId: string | null; folderId: string | null } = { projectId: null, folderId: null };
export const projectView = () => view;
export function setProjectView(projectId: string | null, folderId: string | null = null) {
  view = { projectId, folderId };
  changed();
}

/** The version number changes whenever a Project or the list of open Projects does. */
export const projectsVersion = () => version;
export const openProjects = (): Project[] => [...open.values()].map((o) => o.project);
export const projectById = (id: string) => open.get(id)?.project ?? null;

export function subscribeProjects(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    for (const { project } of open.values()) project.poll().catch(() => {});
  }, POLL_MS);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Shows a Project made elsewhere (a drive other than OneDrive, or a test) as open. */
export function adoptProject(project: Project) {
  track(project);
  setProjectView(project.id);
}

export async function createProject(name: string, me: string, encrypt = false): Promise<Project> {
  // Signed in first, so the Project knows this person by their email from the start.
  await opts.authorize();
  const key = encrypt ? newProjectKey() : null;
  const project = await Project.create(driveFor(key), name, person(me), opts);
  if (key) rememberProjectKey(project.id, key);
  track(project);
  setProjectView(project.id);
  return project;
}

/**
 * Makes a Project in a SharePoint document library folder (`library`, from its link), with the same
 * Microsoft sign-in as OneDrive. Reaching a library can need more access than the person's own
 * OneDrive; that is asked for, once or twice, and the same folder is carried on with.
 */
export async function createSharePointProject(name: string, me: string, library: SharePointLibrary, encrypt = false): Promise<Project> {
  await opts.authorize();
  const key = encrypt ? newProjectKey() : null;
  const base = new SharePointDrive(library.id) as ProjectDrive;
  const attempt = async (tries: number): Promise<Project> => {
    try {
      return await Project.create(driveFor(key, base), name, person(me), opts);
    } catch (err) {
      if (!(err instanceof DriveAuthError) || tries >= 2) throw err;
      await signInWithMicrosoft();
      return attempt(tries + 1);
    }
  };
  const project = await attempt(0);
  rememberSharePointLibrary(library);
  if (key) rememberProjectKey(project.id, key);
  track(project);
  setProjectView(project.id);
  return project;
}

/** Makes a Project in Dropbox (signing in first, in a window of its own). */
export async function createDropboxProject(name: string, me: string, encrypt = false): Promise<Project> {
  await dropboxOpts.authorize();
  const key = encrypt ? newProjectKey() : null;
  const project = await Project.create(driveFor(key, await dropbox()), name, person(me, 'dropbox'), dropboxOpts);
  if (key) rememberProjectKey(project.id, key);
  track(project);
  setProjectView(project.id);
  return project;
}

/**
 * Opens a Project by its ID, or by what someone pasted (this app's `?project=` link, a share ID,
 * or the OneDrive sharing link). With `interactive` (a click) it signs in, and again asks for more
 * access when opening someone else's folder needs it. `show` brings it up in the panel (by default
 * when opened by a click).
 */
export async function openProject(idOrLink: string, me: string, interactive: boolean, show = interactive): Promise<Project> {
  let id = idFromText(idOrLink);
  if (!id) throw new Error(msg('That is not a Project link. Paste the link the owner sent, or the OneDrive, SharePoint or Dropbox link to the Project folder.'));
  // A Dropbox folder link: the Project ID is its shared folder's, which Dropbox tells a member.
  if (id.startsWith(DROPBOX_LINK)) {
    if (interactive) await dropboxOpts.authorize();
    id = await (await dropbox()).idFromLink(id.slice(DROPBOX_LINK.length));
  }
  // An encrypted Project's key comes after # in its link.
  const key = parseProjectKey(idOrLink);
  if (key) rememberProjectKey(id, key);
  const existing = open.get(id)?.project;
  if (existing) {
    if (show) setProjectView(id);
    return existing;
  }
  if (isLocalFolderId(id)) {
    const project = await Project.open(driveFor(projectKey(id), new FolderDrive(id) as ProjectDrive), id, person(me), { ...localOpts, interactive });
    track(project);
    if (show) setProjectView(project.id);
    return project;
  }
  if (isDropboxId(id)) {
    const project = await Project.open(driveFor(projectKey(id), await dropbox()), id, person(me, 'dropbox'), { ...dropboxOpts, interactive });
    track(project);
    if (show) setProjectView(project.id);
    return project;
  }
  // Signed in (or the remembered account known) first, so the Project knows this person by email.
  if (interactive) await opts.authorize();
  else await microsoftUserRestored();
  const attempt = () => Project.open(driveFor(projectKey(id)), id, person(me), { ...opts, interactive });
  let project: Project;
  try {
    project = await attempt();
  } catch (err) {
    if (!(err instanceof DriveAuthError) || !interactive) throw err;
    // Someone else's folder can need more access (once or twice): ask, and try again.
    await signInWithMicrosoft();
    try {
      project = await attempt();
    } catch (again) {
      if (!(again instanceof DriveAuthError)) throw again;
      await signInWithMicrosoft();
      project = await attempt();
    }
  }
  track(project);
  if (show) setProjectView(project.id);
  return project;
}

/** Stops showing a Project here (the Project itself is untouched). */
export function closeProject(id: string) {
  open.get(id)?.off();
  open.get(id)?.project.close();
  open.delete(id);
  forgetProject(id);
  if (view.projectId === id) view = { projectId: null, folderId: null };
  changed();
}

/** What `idFromText` puts before a Dropbox folder link, which `openProject` turns into the Project's ID. */
const DROPBOX_LINK = 'dbxlink:';

/** Whether opening this Project ID (from `idFromText`) signs in to Dropbox rather than Microsoft. */
export const opensInDropbox = (id: string): boolean => isDropboxId(id) || id.startsWith(DROPBOX_LINK);

/** Where a Project is kept, from its ID. */
export function projectPlace(id: string): 'onedrive' | 'sharepoint' | 'dropbox' | 'folder' {
  if (isLocalFolderId(id)) return 'folder';
  if (isDropboxId(id)) return 'dropbox';
  return isSharePointId(id) ? 'sharepoint' : 'onedrive';
}

/**
 * The Project ID in what someone pasted: this app's `?project=` link, a Project ID, or the link to
 * the Project folder in OneDrive, SharePoint or Dropbox (a Dropbox link comes back as `dbxlink:` and
 * the link, for `openProject` to look up).
 */
export function idFromText(text: string): string | null {
  const t = text.trim();
  if (/^lf:[\w-]+:[\w-]*$/.test(t) || isDropboxId(t)) return t;
  try {
    const param = new URL(t).searchParams.get('project');
    if (param && (/^u![\w-]{8,}$/.test(param) || isDropboxId(param))) return param;
  } catch {
    // Not a link.
  }
  const dropboxLink = parseDropboxLink(t);
  if (dropboxLink) return `${DROPBOX_LINK}${dropboxLink}`;
  return parseOneDriveInvite(t);
}
