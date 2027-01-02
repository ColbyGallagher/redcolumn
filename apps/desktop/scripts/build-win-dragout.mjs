// Builds dist/win-dragout.node from native/win-dragout on Windows: the native OLE drag source that
// lets the user drop thumbnails onto Explorer before PDF extraction finishes (src/winDragOut.ts).
// The Windows package ships it as an extra resource outside app.asar. Elsewhere there is nothing to
// build.
//
// Without Rust (`cargo`) a development build goes on without it and falls back to Electron's
// `startDrag` with a temp file. `--require` (the Windows package scripts) fails instead.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const desktopDir = path.join(import.meta.dirname, '..');
const crateDir = path.join(desktopDir, 'native', 'win-dragout');
const manifest = path.join(crateDir, 'Cargo.toml');
const dist = path.join(desktopDir, 'dist');
const out = path.join(dist, 'win-dragout.node');
const required = process.argv.includes('--require');

if (process.platform !== 'win32') process.exit(0);

const archArg = process.argv.find((a) => a.startsWith('--arch='))?.slice('--arch='.length) ?? process.arch;
const target = archArg === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';

function findCargo() {
  const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
  const homeBin = path.join(cargoHome, 'bin', 'cargo.exe');
  for (const candidate of ['cargo', homeBin]) {
    if (candidate !== 'cargo' && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const cargo = findCargo();
if (!cargo) {
  if (required) {
    throw new Error('cargo (Rust toolchain) is needed to build win-dragout.node (https://rustup.rs)');
  }
  console.warn('build-win-dragout: cargo not found; Windows virtual-file drag-out will fall back to temp-file drag');
  process.exit(0);
}

const cargoBinDir = path.dirname(cargo);
const env =
  cargo !== 'cargo'
    ? { ...process.env, PATH: `${cargoBinDir}${path.delimiter}${process.env.PATH ?? ''}` }
    : process.env;

execFileSync(cargo, ['build', '--release', '--locked', '--manifest-path', manifest, '--target', target], {
  stdio: 'inherit',
  env,
});

const built = path.join(crateDir, 'target', target, 'release', 'win_dragout.dll');
if (!existsSync(built)) {
  throw new Error(`Expected built addon at ${built}`);
}

mkdirSync(dist, { recursive: true });
copyFileSync(built, out);
