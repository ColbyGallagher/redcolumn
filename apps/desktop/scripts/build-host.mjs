// Bundles services/server into the folder the desktop app ships as resources/host, which plain Node
// runs with no workspace and no install:
//
//   package.json            the app's version, which the server reports
//   dist/hosted.mjs         the server
//   dist/host-admin.mjs     admin tasks
//   dist/pdfWorker.mjs      the thread the server reads PDFs on
//   migrations/*.sql
//   pdfium.wasm
//   node_modules/@node-rs/  argon2's native package for one platform, which cannot be bundled
//
// Nothing else is loaded from outside the bundle but Node's own modules: the build fails otherwise.
//
//   node scripts/build-host.mjs [--arch=x64|arm64]   for packaging, into dist/host-server
//   node scripts/build-host.mjs --out=<empty folder> for this machine, to test the bundle
//
// Where the app cannot host yet, packaging gets no dist/host-server at all rather than one that cannot run.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BUNDLE_DIR, bareImports, checkNativeImports, copyMigrations } from './host-files.mjs';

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
const out = testOut ? resolve(testOut) : join(desktop, 'dist', BUNDLE_DIR);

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

const argon2Target = ARGON2_PACKAGES[target];
if (!argon2Target) {
  throw new Error(`The server cannot be bundled for ${target}. It can be for ${Object.keys(ARGON2_PACKAGES).join(', ')}.`);
}
const nativeName = `@node-rs/argon2-${argon2Target}`;

// Optional add-ons of pg and ws, which work without them. Left as imports, Node would run whatever
// has their name in a folder above the install.
const ABSENT = ['bufferutil', 'utf-8-validate', 'pg-native'];
const STUBBED = [...ABSENT, '@node-rs/argon2', './pdfiumInstalled.ts'];
const hostModules = {
  name: 'redcolumn-host-modules',
  enforce: 'pre',
  resolveId: (id) => (STUBBED.includes(id) ? `\0host:${id}` : null),
  load(id) {
    if (!id.startsWith('\0host:')) return null;
    const name = id.slice('\0host:'.length);
    // argon2's own loader also tries environment variables (NAPI_RS_*) and other packages, so the
    // shipped binary is loaded by its path instead.
    if (name === '@node-rs/argon2') {
      const binary = `../node_modules/${nativeName}/argon2.${argon2Target}.node`;
      return `import { createRequire } from 'node:module';
export const { hash, verify } = createRequire(import.meta.url)(${JSON.stringify(binary)});`;
    }
    // Never reached: hosted.ts always names the bundle's PDFium.
    if (name === './pdfiumInstalled.ts') {
      return `export function installedPdfiumWasmPath() { throw new Error('PDFIUM_WASM_PATH is not set'); }`;
    }
    const message = JSON.stringify(`Cannot find module '${name}'`);
    return `module.exports = {};
throw Object.assign(new Error(${message}), { code: 'MODULE_NOT_FOUND' });`;
  },
};

// The web app's Vite: the desktop package does not depend on it.
const { build, parseAst } = await import(pathToFileURL(join(root, 'apps/web/node_modules/vite/dist/node/index.js')).href);

// One build per entry, so each is a single file and finds ../migrations and ../package.json from dist/.
for (const [entry, fileName] of [
  ['hosted.ts', 'hosted.mjs'],
  ['hostAdmin.ts', 'host-admin.mjs'],
  ['pdfWorker.ts', 'pdfWorker.mjs'],
]) {
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    root: server,
    logLevel: 'warn',
    plugins: [hostModules],
    ssr: { noExternal: true },
    build: {
      ssr: join(server, 'src', entry),
      target: 'node24',
      outDir: join(out, 'dist'),
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        output: { format: 'es', entryFileNames: fileName, codeSplitting: false },
      },
    },
  });
}

for (const file of readdirSync(join(out, 'dist'))) {
  const bare = bareImports(readFileSync(join(out, 'dist', file), 'utf8'), parseAst);
  if (bare.length) throw new Error(`${file} loads modules that do not ship with it: ${bare.join(', ')}`);
}

copyMigrations(join(server, 'migrations'), join(out, 'migrations'));

const fromPdfCore = createRequire(join(root, 'packages/pdf-core/package.json'));
cpSync(fromPdfCore.resolve('@embedpdf/pdfium/pdfium.wasm'), join(out, 'pdfium.wasm'));

const argon2 = dirname(createRequire(join(server, 'package.json')).resolve('@node-rs/argon2'));
const native = dirname(createRequire(join(argon2, 'package.json')).resolve(nativeName));
cpSync(native, join(out, 'node_modules', nativeName), { recursive: true, dereference: true });
if (target === 'win32-x64') checkNativeImports(out);

const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
writeFileSync(join(out, 'package.json'), `${JSON.stringify({ version, type: 'module' })}\n`);
console.log(`server ${version} (${target}) bundled into ${out}`);
