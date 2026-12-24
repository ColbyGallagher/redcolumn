// The PostgreSQL package that hosting runs on, as apps/desktop/scripts/package-postgres.mjs builds it.
// It is not in the installer: the app downloads it when hosting is first set up.

export interface PostgresComponent {
  /** Our package revision, and the name of the folder it is installed in. */
  build: string;
  /** What `postgres --version` must report. */
  version: string;
  url: string;
  /** Bytes of the zip, and of its contents unpacked. */
  size: number;
  installedSize: number;
  sha256: string;
  /** SHA-256 of the package's own list of its files (FILE_LIST). */
  filesSha256: string;
}

/** The list inside the package of every other file in it, as "<SHA-256> <size> <name>" lines. */
export const FILE_LIST = 'share/redcolumn-files.txt';

/** No file name in the package, with its folders, is longer than this. */
export const LONGEST_NAME = 64;

/**
 * The size and hashes are what the script printed: the file published as the release asset below
 * must have exactly these, or every download is refused.
 */
export const POSTGRES_PACKAGE: PostgresComponent = {
  build: '17.12-1',
  version: '17.12',
  url: 'https://github.com/ColbyGallagher/redcolumn/releases/download/host-postgres-17.12-1/host-postgres-17.12-1-win-x64.zip',
  size: 27_708_448,
  installedSize: 65_140_068,
  sha256: 'cd061eacb6f2f3a208cf420f63264f2512c0e5aecfb1a8832ba35b90cceceaae',
  filesSha256: '947873adb5e4c7d29c39b6e36ad1273d4590fce9e65d93ede07bce99c457d691',
};
