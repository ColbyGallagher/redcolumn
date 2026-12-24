// The parts of scripts/package-postgres.mjs that can be tested without downloading anything.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
// A plain .mjs script with no type declarations.
// @ts-expect-error TS7016
import { BUILD, FILE_LIST as SCRIPT_FILE_LIST, LGPL_SOURCES, LONGEST_NAME as SCRIPT_LONGEST_NAME, NOTICE_SOURCES, PACKAGE_NAME, UNUSED_ADDONS, commentWith, dllsWithoutNotice, fileList, missingImports, peImports, unshippedExtensions, zipBytes } from '../../scripts/package-postgres.mjs';
import { FILE_LIST, LONGEST_NAME, POSTGRES_PACKAGE } from './package';

test('the app asks for the package the script builds', () => {
  assert.equal(POSTGRES_PACKAGE.build, BUILD);
  assert.equal(PACKAGE_NAME, `host-postgres-${BUILD}-win-x64.zip`);
  assert.ok(POSTGRES_PACKAGE.url.endsWith(`/releases/download/host-postgres-${BUILD}/${PACKAGE_NAME}`));
  assert.ok(BUILD.startsWith(`${POSTGRES_PACKAGE.version}-`));
  assert.equal(SCRIPT_FILE_LIST, FILE_LIST);
  assert.equal(SCRIPT_LONGEST_NAME, LONGEST_NAME);
});

test('the zip has the same bytes whatever order the files come in, and holds them unchanged', () => {
  const files = [
    { name: 'share/b.txt', data: Buffer.from('b'.repeat(500)) },
    { name: 'bin/a.exe', data: Buffer.from('a') },
  ];
  const bytes: Buffer = zipBytes(files);
  assert.deepEqual(zipBytes([...files].reverse()), bytes);
  // First entry: bin/a.exe, too small to be worth compressing.
  assert.equal(bytes.toString('latin1', 30, 39), 'bin/a.exe');
  assert.equal(bytes.toString('latin1', 39, 40), 'a');
  // Second: deflated.
  const second = 40;
  assert.equal(bytes.readUInt16LE(second + 8), 8);
  const packed = bytes.readUInt32LE(second + 18);
  assert.equal(inflateRawSync(bytes.subarray(second + 30 + 11, second + 30 + 11 + packed), { maxOutputLength: 1000 }).toString(), 'b'.repeat(500));
});

/** A 64-bit PE file with one section, at RVA 0x1000, holding an import and a delay-load table. */
function peFile(imports: string[], delayed: string[]): Buffer {
  const file = Buffer.alloc(0x400);
  const pe = 0x80;
  file.writeUInt32LE(pe, 0x3c);
  file.write('PE\0\0', pe, 'latin1');
  file.writeUInt16LE(1, pe + 6); // sections
  file.writeUInt16LE(240, pe + 20); // optional header size
  const optional = pe + 24;
  file.writeUInt16LE(0x20b, optional);
  const section = optional + 240;
  file.writeUInt32LE(0x200, section + 8);
  file.writeUInt32LE(0x1000, section + 12);
  file.writeUInt32LE(0x200, section + 16);
  file.writeUInt32LE(0x200, section + 20);
  let names = 0x100;
  const table = (at: number, directory: number, stride: number, nameAt: number, list: string[]) => {
    file.writeUInt32LE(0x1000 + at, optional + 112 + directory * 8);
    list.forEach((name, i) => {
      file.writeUInt32LE(0x1000 + names, 0x200 + at + i * stride + nameAt);
      names += file.write(`${name}\0`, 0x200 + names, 'latin1');
    });
  };
  table(0, 1, 20, 12, imports);
  table(0x80, 13, 32, 4, delayed);
  return file;
}

test('reads both import tables, and names what neither the package nor Windows has', () => {
  const imports: string[] = peImports(peFile(['KERNEL32.dll', 'VCRUNTIME140.dll', 'api-ms-win-crt-heap-l1-1-0.dll'], ['MSVCP140.dll']));
  assert.deepEqual(imports, ['kernel32.dll', 'vcruntime140.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'msvcp140.dll']);
  assert.deepEqual(missingImports(imports, new Set(['vcruntime140.dll'])), ['msvcp140.dll']);
  assert.deepEqual(missingImports(imports, new Set(['vcruntime140.dll', 'msvcp140.dll'])), []);
});

test('the LGPL sources are the releases the DLLs report, each with its hash', () => {
  // libintl-9.dll says 0.19.8. That release builds version 9 of the library; 0.19.8.1 builds 8.
  assert.deepEqual(
    LGPL_SOURCES.map((s: { url: string; sha256: string }) => [s.url, s.sha256]),
    [
      ['https://ftp.gnu.org/pub/gnu/gettext/gettext-0.19.8.tar.gz', '3da4f6bd79685648ecf46dab51d66fcdddc156f41ed07e580a696a38ac61d48f'],
      ['https://ftp.gnu.org/pub/gnu/libiconv/libiconv-1.15.tar.gz', 'ccf536620a45458d26ba83887a983b96827001e92a13847b45e4925cc8913178'],
    ],
  );
});

test('the list of files gives each one its SHA-256 and size, whatever order they come in', () => {
  const files = [
    { name: 'share/b c.txt', data: Buffer.from('four') },
    { name: 'bin/a.exe', data: Buffer.from('a') },
  ];
  assert.equal(
    fileList(files).toString(),
    'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb 1 bin/a.exe\n' +
      '04efaf080f5a3e74e1c29d1ca6a48569382cbbcd324e8d59d2b83ef21c039f00 4 share/b c.txt\n',
  );
  assert.deepEqual(fileList([...files].reverse()), fileList(files));
});

test('an extension is left out when its library is, and kept when it has none', () => {
  const control = (name: string, library?: string) => ({
    name: `${name}.control`,
    text: `comment = 'x'\n${library ? `module_pathname = '$libdir/${library}'\n` : ''}`,
  });
  const controls = [control('plpgsql', 'plpgsql'), control('plperl', 'plperl'), control('hstore_plpython3u', 'hstore_plpython3'), control('xml2', 'PGXML'), control('plain')];
  assert.deepEqual(unshippedExtensions(controls, new Set(['plpgsql.dll', 'pgxml.dll'])), ['plperl', 'hstore_plpython3u']);
});

test('extensions whose licences would need more than the package gives are left out', () => {
  for (const name of ['fuzzystrmatch.dll', 'fuzzystrmatch.control', 'fuzzystrmatch--1.2.sql', 'uuid-ossp.dll', 'uuid-ossp.control', 'uuid-ossp--1.1.sql', 'uuid-ossp--1.0--1.1.sql']) assert.match(name, UNUSED_ADDONS);
  for (const name of ['pgcrypto.dll', 'plpgsql.control', 'pg_trgm--1.6.sql']) assert.doesNotMatch(name, UNUSED_ADDONS);
});

test('a library with no notice listed for it is found', () => {
  assert.deepEqual(dllsWithoutNotice(['libpq.dll', 'ICUUC67.dll', 'vcruntime140.dll', 'zlib1.dll', 'libnew.dll', 'pg_dump.exe']), ['libnew.dll']);
});

test('takes the comment with the notice out of a source file', () => {
  const source = '/* first.c */\nint a; /*\n * Copyright: someone\n */\nint b; /* last */';
  assert.equal(commentWith(source, 'Copyright'), '/*\n * Copyright: someone\n */');
  assert.throws(() => commentWith(source, 'MIT License'), /No comment/);
});

test('every upstream notice is pinned by its hash, at an https address, under a name of its own', () => {
  for (const { url, sha256 } of NOTICE_SOURCES as { url: string; sha256: string }[]) {
    assert.equal(new URL(url).protocol, 'https:');
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
  const files = NOTICE_SOURCES.map((s: { file: string }) => s.file);
  assert.equal(new Set(files).size, files.length);
});
