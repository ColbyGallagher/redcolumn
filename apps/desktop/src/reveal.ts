import fs from 'node:fs/promises';
import type { PathAllowlist } from './allowlist';

/** True when an existing regular file lives at `filePath`. */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** The path an opaque file token stands for, or null when the token is unknown or the file is gone. */
async function existingPath(allowlist: PathAllowlist, token: unknown, exists: (fullPath: string) => Promise<boolean>): Promise<string | null> {
  if (typeof token !== 'string' || !token) return null;
  const resolvedPath = allowlist.get(token);
  return resolvedPath && (await exists(resolvedPath)) ? resolvedPath : null;
}

/**
 * Resolves an opaque file token via the allowlist, verifies the path still exists on disk,
 * and reveals it in the OS file manager. Arbitrary paths from the renderer are never accepted.
 */
export async function revealFileByToken(
  allowlist: PathAllowlist,
  token: unknown,
  showItemInFolder: (fullPath: string) => void,
  exists: (fullPath: string) => Promise<boolean> = fileExists,
): Promise<boolean> {
  const resolvedPath = await existingPath(allowlist, token, exists);
  if (!resolvedPath) return false;
  showItemInFolder(resolvedPath);
  return true;
}

/**
 * Puts the full path of a token's file on the clipboard, as plain text, and answers only whether it
 * worked. The page may read the clipboard (installPermissions in security.ts), so it could read the
 * path back, but only for a file whose token it already holds. Rejects when the clipboard cannot be written.
 */
export async function copyPathByToken(
  allowlist: PathAllowlist,
  token: unknown,
  writeText: (text: string) => Promise<void>,
  exists: (fullPath: string) => Promise<boolean> = fileExists,
): Promise<boolean> {
  const resolvedPath = await existingPath(allowlist, token, exists);
  if (!resolvedPath) return false;
  await writeText(resolvedPath);
  return true;
}
