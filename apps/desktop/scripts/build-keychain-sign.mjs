// Builds dist/keychain-sign from native/keychain-sign.swift on macOS: the program that signs with
// a Digital ID in the Keychain (src/osStore.ts). The Mac package ships it as an extra resource.
// It is built for both Apple silicon and Intel in one file, for macOS 12 and later (Electron's
// own minimum). Elsewhere there is nothing to build.
//
// Without Xcode's command line tools (swiftc) a development build goes on without it: Keychain IDs
// are then listed but cannot sign. `--require` (the Mac package) fails instead.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const source = path.join(here, '..', 'native', 'keychain-sign.swift');
const out = path.join(here, '..', 'dist', 'keychain-sign');
const require = process.argv.includes('--require');

if (process.platform !== 'darwin') process.exit(0);
try {
  execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
} catch {
  if (require) throw new Error('swiftc is needed to build keychain-sign (xcode-select --install)');
  console.warn('build-keychain-sign: swiftc not found; Keychain IDs will not sign in this build');
  process.exit(0);
}
const tmp = mkdtempSync(path.join(os.tmpdir(), 'keychain-sign-'));
try {
  const parts = ['arm64', 'x86_64'].map((arch) => {
    const file = path.join(tmp, arch);
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macos12`, '-o', file, source], { stdio: ['ignore', 'ignore', 'inherit'] });
    return file;
  });
  execFileSync('lipo', ['-create', '-output', out, ...parts]);
  // lipo drops the linker's ad-hoc signature, without which Apple silicon will not run it.
  execFileSync('codesign', ['--force', '--sign', '-', out]);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
