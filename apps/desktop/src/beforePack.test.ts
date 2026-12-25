import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { makeTempDir, removeTempDir } from './safe.ts';

const require_ = createRequire(import.meta.url);
const { Arch } = require_('electron-builder') as typeof import('electron-builder');
const beforePack = (require_('../scripts/before-pack.cjs') as { default: (context: object) => Promise<void> }).default;

const FILES = [
  'package.json',
  'dist/hosted.mjs',
  'dist/host-admin.mjs',
  'dist/pdfWorker.mjs',
  'pdfium.wasm',
  'migrations/0001_first.sql',
  'node_modules/@node-rs/argon2-win32-x64-msvc/argon2.win32-x64-msvc.node',
];

test('a Windows x64 build needs the whole bundled server', async () => {
  const projectDir = makeTempDir('redcolumn-pack-');
  const context = (electronPlatformName: string, arch: number) => ({ electronPlatformName, arch, packager: { projectDir } });
  const x64 = () => beforePack(context('win32', Arch.x64));
  try {
    await assert.rejects(x64, /build-host\.mjs/);
    for (const file of FILES) {
      const path = join(projectDir, 'dist', 'host-server', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
    }
    await x64();
    for (const file of FILES) {
      const path = join(projectDir, 'dist', 'host-server', file);
      rmSync(path);
      await assert.rejects(x64, /lacks/, file);
      writeFileSync(path, '');
    }
    rmSync(join(projectDir, 'dist'), { recursive: true });
    for (const [platform, arch] of [['win32', Arch.arm64], ['darwin', Arch.x64], ['linux', Arch.x64]] as const) {
      await beforePack(context(platform, arch));
    }
  } finally {
    delete process.env.ELECTRON_BUILDER_7Z_FILTER;
    removeTempDir(projectDir);
  }
});
