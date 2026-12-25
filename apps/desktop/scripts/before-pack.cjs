// electron-builder beforePack hook (electron-builder.yml).
//
// A Windows x64 build ships the server that hosting runs (build-host.mjs). electron-builder only
// warns about a missing extra resource, so the build is stopped here instead.
//
// The NSIS installer carries the app as a 7z archive. For arm64 binaries 7-Zip picks its ARM64
// branch filter (7-Zip 23 and later), which the Nsis7z plugin that extracts the archive at install
// time cannot decode: the install ends up with every .exe and .dll missing and app.asar empty.
// Forcing the x86 BCJ filter keeps the archive readable; it only costs a little compression on
// the arm64 binaries. x64 builds already get BCJ, so they are unchanged.
//
// electron-builder reads ELECTRON_BUILDER_7Z_FILTER when it writes the archive, after this hook.

const { existsSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

const HOST_FILES = [
  'package.json',
  'dist/hosted.mjs',
  'dist/host-admin.mjs',
  'dist/pdfWorker.mjs',
  'pdfium.wasm',
  'node_modules/@node-rs/argon2-win32-x64-msvc/argon2.win32-x64-msvc.node',
];

function missingHostFiles(dir) {
  const missing = HOST_FILES.filter((file) => !existsSync(join(dir, file)));
  const migrations = join(dir, 'migrations');
  if (!existsSync(migrations) || !readdirSync(migrations).some((f) => f.endsWith('.sql'))) missing.push('migrations/*.sql');
  return missing;
}

exports.default = async function beforePack(context) {
  if (context.electronPlatformName === 'win32' && context.arch === Arch.x64) {
    const host = join(context.packager.projectDir, 'dist', 'host-server');
    const missing = missingHostFiles(host);
    if (missing.length) throw new Error(`${host} lacks ${missing.join(', ')}. Run node scripts/build-host.mjs first.`);
  }
  if (context.electronPlatformName === 'win32' && context.arch === Arch.arm64 && !process.env.ELECTRON_BUILDER_7Z_FILTER) {
    process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ';
  }
};
