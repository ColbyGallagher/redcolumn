// Builds dist/keychain-sign from native/keychain-sign.swift on macOS: the program that signs with
// a Digital ID in the Keychain (src/osStore.ts). The Mac package ships it as an extra resource.
// It is built for both Apple silicon and Intel in one file, for macOS 12 and later (Electron's
// own minimum). Elsewhere there is nothing to build.
//
// Without Xcode's command line tools (swiftc) a development build goes on without it: Keychain IDs
// are then listed but cannot sign. `--require` (the Mac package) fails instead.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

// import.meta.dirname, not the URL's pathname: that stays percent-encoded (a space in the path).
const source = path.join(import.meta.dirname, '..', 'native', 'keychain-sign.swift');
const dist = path.join(import.meta.dirname, '..', 'dist');
const out = path.join(dist, 'keychain-sign');
const required = process.argv.includes('--require');

if (process.platform !== 'darwin') process.exit(0);
try {
  execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
} catch {
  if (required) throw new Error('swiftc is needed to build keychain-sign (xcode-select --install)');
  console.warn('build-keychain-sign: swiftc not found; Keychain IDs will not sign in this build');
  process.exit(0);
}
const tmp = makeTempDir('keychain-sign-');
try {
  const parts = ['arm64', 'x86_64'].map((arch) => {
    const file = path.join(tmp, arch);
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macos12`, '-o', file, source], { stdio: ['ignore', 'ignore', 'inherit'] });
    return file;
  });
  mkdirSync(dist, { recursive: true });
  execFileSync('lipo', ['-create', '-output', out, ...parts]);
  // lipo drops the linker's ad-hoc signature, without which Apple silicon will not run it.
  execFileSync('codesign', ['--force', '--sign', '-', out]);
} finally {
  removeTempDir(tmp);
}
