// Bundles services/server into the folder the desktop app ships as resources/host, which plain Node
// runs with no workspace and no install:
//
//   package.json            the app's version, which the server reports
//   dist/hosted.mjs         the server
//   dist/host-admin.mjs     admin tasks
//   migrations/*.sql
//   pdfium.wasm
//   node_modules/@node-rs/  argon2 and its native package for one platform, which cannot be bundled
//
//   node scripts/build-host.mjs [--arch=x64|arm64]   for packaging, into dist/host
//   node scripts/build-host.mjs --out=<empty folder> for this machine, to test the bundle
//
// Where the app cannot host yet, packaging gets no dist/host at all rather than one that cannot run.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOSTING_TARGETS = new Set(['win32-x64']);
const ARGON2_PACKAGES = {
  'win32-x64': 'win32-x64-msvc',
  'linux-x64': 'linux-x64-gnu',
  'linux-arm64': 'linux-arm64-gnu',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
};

const desktop = resolve(import.meta.dirname, '..');
const root = resolve(desktop, '../..');
const server = join(root, 'services/server');

const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const arch = option('arch') ?? process.arch;
const testOut = option('out');
const target = `${process.platform}-${arch}`;
const out = testOut ? resolve(testOut) : join(desktop, 'dist', 'host');

if (testOut) {
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`);
} else {
  // Also removes what an earlier build for another architecture left.
  rmSync(out, { recursive: true, force: true });
  if (!HOSTING_TARGETS.has(target)) {
    console.log(`No server is packaged for ${target}: hosting is not supported there yet.`);
    process.exit(0);
  }
}

// The web app's Vite: the desktop package does not depend on it.
const { build } = await import(pathToFileURL(join(root, 'apps/web/node_modules/vite/dist/node/index.js')).href);

// One build per entry, so each is a single file and finds ../migrations and ../package.json from dist/.
for (const [entry, fileName] of [
  ['hosted.ts', 'hosted.mjs'],
  ['hostAdmin.ts', 'host-admin.mjs'],
]) {
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    root: server,
    logLevel: 'warn',
    ssr: { noExternal: true, external: ['@node-rs/argon2'] },
    build: {
      ssr: join(server, 'src', entry),
      target: 'node24',
      outDir: join(out, 'dist'),
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        // Optional add-ons of pg and ws, which work without them.
        external: ['@node-rs/argon2', 'pg-native', 'bufferutil', 'utf-8-validate'],
        output: { format: 'es', entryFileNames: fileName, codeSplitting: false },
      },
    },
  });
}

mkdirSync(join(out, 'migrations'), { recursive: true });
for (const name of readdirSync(join(server, 'migrations')).filter((f) => f.endsWith('.sql'))) {
  // A migration's checksum is recorded in the database, so a Windows checkout with CRLF line endings
  // must not give it another one than the server built from source on Linux has.
  const sql = readFileSync(join(server, 'migrations', name), 'utf8').replaceAll('\r\n', '\n');
  writeFileSync(join(out, 'migrations', name), sql);
}

const fromPdfCore = createRequire(join(root, 'packages/pdf-core/package.json'));
cpSync(fromPdfCore.resolve('@embedpdf/pdfium/pdfium.wasm'), join(out, 'pdfium.wasm'));

const argon2 = dirname(createRequire(join(server, 'package.json')).resolve('@node-rs/argon2'));
const nativeName = `@node-rs/argon2-${ARGON2_PACKAGES[target]}`;
const native = dirname(createRequire(join(argon2, 'package.json')).resolve(nativeName));
cpSync(argon2, join(out, 'node_modules/@node-rs/argon2'), { recursive: true, dereference: true });
cpSync(native, join(out, 'node_modules', nativeName), { recursive: true, dereference: true });

const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
writeFileSync(join(out, 'package.json'), `${JSON.stringify({ version, type: 'module' })}\n`);
console.log(`server ${version} (${target}) bundled into ${out}`);
