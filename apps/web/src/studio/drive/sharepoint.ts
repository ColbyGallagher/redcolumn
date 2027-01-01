import { msg } from '@nb/i18n';
import { readLocal, writeLocal } from '../local';
import { OneDrive, shareIdFromUrl, urlFromShareId, type OneDriveTestOptions } from './onedrive';

/**
 * Projects in a SharePoint document library, over the same Microsoft sign-in and Graph calls as
 * OneDrive. The person picks a library folder by pasting its SharePoint link; Graph's /shares
 * endpoint opens it with Files.ReadWrite.All (the access joining someone's OneDrive folder already
 * asks for), so no Sites.* permission is needed. Only making the Project folder differs from
 * OneDrive: everything else (opening by link, sharing, check-out locks) is OneDrive's own code.
 */
export class SharePointDrive extends OneDrive {
  /** The library folder (a share ID, `u!…`) new Project folders go in. */
  readonly library: string;

  constructor(library: string, token?: (scopes: string[]) => Promise<string>, options: OneDriveTestOptions = {}) {
    super(token, options);
    this.library = library;
  }

  /** Makes the Project folder inside the chosen library folder. */
  override async createFolder(name: string): Promise<string> {
    const pending = this.unshared.get(name);
    if (pending) return pending;
    return this.createFolderIn(await this.resolve(this.library), name);
  }

  /** A library belongs to an organization: a link for its people first, one for anyone only if that is refused. */
  protected override async linkScopes(): Promise<string[]> {
    return ['organization', 'anonymous'];
  }
}

/** Whether a sharing URL is a SharePoint site's (not someone's OneDrive for work, which lives on `-my.sharepoint.com`). */
export function isSharePointUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const tenant = /^([a-z0-9-]+)\.sharepoint\.com$/.exec(u.hostname.toLowerCase())?.[1];
    return !!tenant && !tenant.endsWith('-my');
  } catch {
    return false;
  }
}

/** Whether a Project ID (a share ID) opens a folder in a SharePoint site. */
export function isSharePointId(id: string): boolean {
  const url = urlFromShareId(id);
  return !!url && isSharePointUrl(url);
}

/** A library folder someone chose for Projects in this browser. */
export interface SharePointLibrary {
  /** The folder's share ID (`u!…`). */
  id: string;
  /** The link as pasted, shown to tell libraries apart. */
  url: string;
}

const LIBRARIES = 'nb.sharepoint.libraries';

/** The library folders chosen in this browser, most recent first. */
export function sharePointLibraries(): SharePointLibrary[] {
  const saved = readLocal<unknown>(LIBRARIES, []);
  return Array.isArray(saved) ? (saved as SharePointLibrary[]).filter((l) => l && typeof l.id === 'string' && typeof l.url === 'string') : [];
}

/** Remembers a library folder, so "New project in SharePoint" offers it again. */
export function rememberSharePointLibrary(library: SharePointLibrary) {
  writeLocal(LIBRARIES, [library, ...sharePointLibraries().filter((l) => l.id !== library.id)].slice(0, 10));
}

/**
 * The library folder in what someone pasted: a SharePoint link to a folder (a sharing link, or the
 * address of the folder in the browser). Throws a readable error for anything else.
 */
export function parseSharePointLibrary(text: string): SharePointLibrary {
  const url = text.trim();
  // The share ID comes from the link itself, never from a `?onedrive=` parameter that could name another host.
  const id = isSharePointUrl(url) ? shareIdFromUrl(url) : '';
  if (!isSharePointId(id)) throw new Error(msg('That is not a SharePoint link. Open the library folder in SharePoint, choose Copy link, and paste that link.'));
  return { id, url };
}

/** A short name for a library link: the site and the folder, as far as the link says. */
export function libraryLabel(library: SharePointLibrary): string {
  try {
    const u = new URL(library.url);
    const path = decodeURIComponent(u.pathname).split('/').filter((p) => p && !/^:[a-z]:$/i.test(p));
    return [u.hostname.split('.')[0], ...path.slice(-2)].join(' / ');
  } catch {
    return library.url;
  }
}
