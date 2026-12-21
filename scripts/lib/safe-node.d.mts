/** A new, empty, private (0700) folder with a unique name under the system temp folder. */
export function makeTempDir(prefix?: string): string;
/** Deletes a folder made by makeTempDir and everything in it. */
export function removeTempDir(dir: string): void;
/** The text with every regular-expression special character escaped. */
export function escapeRegExp(text: string): string;
