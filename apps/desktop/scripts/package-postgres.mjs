// Builds the PostgreSQL package that "Host on this computer" downloads (apps/desktop/src/host).
// Run by the maintainer on Windows x64, never by CI and never as part of the installer:
//
//   node apps/desktop/scripts/package-postgres.mjs [--out <folder>]
//
// It takes EDB's official Windows zip of PostgreSQL, keeps what hosting needs, adds Microsoft's
// Visual C++ runtime files (the zip has none) and the licences, and writes a zip that is the same
// bytes every time for the same input and Node version. It publishes nothing. Publish the zip as an
// asset of the release host-postgres-<BUILD>, with the source archives it names, then copy the sizes
// and hashes it prints into POSTGRES_PACKAGE (../src/host/package.ts).
//
// The Visual C++ files may only be redistributed by someone licensed for Visual Studio (Community
// is enough for an open source project): https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { crc32, deflateRawSync } from 'node:zlib';
import { makeTempDir, removeTempDir } from '../../../scripts/lib/safe-node.mjs';

const run = promisify(execFile);

/** Our package revision: the PostgreSQL version, then a number that goes up when the package changes. */
export const BUILD = '17.12-1';
export const PACKAGE_NAME = `host-postgres-${BUILD}-win-x64.zip`;

/** What is downloaded. Each is checked against its SHA-256 before it is used. */
const INPUTS = {
  postgres: {
    // EDB's "-4" is their own build number of 17.12. The hash matched their published .sha256 file.
    url: 'https://get.enterprisedb.com/postgresql/postgresql-17.12-4-windows-x64-binaries.zip',
    sha256: 'a8cc32b7b87f849fe02f53a07a08f5f3fea1941bd607d347f1454e0502806a08',
    file: 'postgresql-17.12-4-windows-x64-binaries.zip',
  },
  vcRedist: {
    // The versioned address that https://aka.ms/vc14/vc_redist.x64.exe redirected to.
    url: 'https://download.visualstudio.microsoft.com/download/pr/c5d455ba-0384-409f-a5c4-c8faba4b0205/7ACA0477C32519E54D888102ECF02495C8C05F83D61858A73BF75958DDC29835/VC_redist.x64.exe',
    sha256: '7aca0477c32519e54d888102ecf02495c8c05f83d61858a73bf75958ddc29835',
    file: 'VC_redist.x64.exe',
  },
};

export const EXECUTABLES = ['postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'pg_dump.exe', 'pg_restore.exe'];
export const RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];

/**
 * Part of every Windows 10 and 11, along with the Universal CRT (api-ms-win-*, ext-ms-win-*). A list
 * on purpose: what this PC has in System32 includes things a clean PC does not, the Visual C++
 * runtime above all.
 */
const WINDOWS_DLLS = new Set(
  ['advapi32', 'bcrypt', 'crypt32', 'gdi32', 'iphlpapi', 'kernel32', 'ole32', 'oleaut32', 'secur32', 'shell32', 'shlwapi', 'user32', 'version', 'wldap32', 'ws2_32'].map((n) => `${n}.dll`),
);

/**
 * Not needed, and left out: EDB's own add-ons (a debugger and a statistics collector, under other
 * licences), uuid-ossp, whose DLL has the OSSP uuid library built into it, with no notice, and
 * fuzzystrmatch, part of which is under Perl's terms.
 */
export const UNUSED_ADDONS = /^(plugin_debugger|system_stats|pldbgapi|uuid-ossp|fuzzystrmatch)/i;

/** No name in the package is longer: the app relies on this to refuse too long a folder early. */
export const LONGEST_NAME = 64;

/** The list inside the package of every other file in it, which the app compares an installed copy with. */
export const FILE_LIST = 'share/redcolumn-files.txt';

/** "<SHA-256> <size> <name>" for each of `files` ({ name, data }), sorted by name. */
export function fileList(files) {
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : 1));
  const line = ({ name, data }) => `${createHash('sha256').update(data).digest('hex')} ${data.length} ${name}\n`;
  return Buffer.from(sorted.map(line).join(''));
}

/**
 * The extensions whose library is not among `libraries` (lower-case file names), so that they could
 * not be created: those for Perl, Python and Tcl. `controls` is a list of { name, text }.
 */
export function unshippedExtensions(controls, libraries) {
  return controls
    .filter(({ text }) => {
      const library = /^module_pathname\s*=\s*'\$libdir\/([^']+)'/m.exec(text)?.[1];
      return library !== undefined && !libraries.has(`${library.toLowerCase()}.dll`);
    })
    .map(({ name }) => name.replace(/\.control$/, ''));
}

/**
 * The source of the two LGPL libraries in the package, for the versions their DLLs report. These
 * archives are attached to the same release as the package. gettext is 0.19.8 and not 0.19.8.1:
 * the first builds libintl-9.dll, as here, and the second libintl-8.dll.
 */
export const LGPL_SOURCES = [
  {
    name: 'gettext',
    version: '0.19.8',
    library: 'libintl-9.dll',
    url: 'https://ftp.gnu.org/pub/gnu/gettext/gettext-0.19.8.tar.gz',
    sha256: '3da4f6bd79685648ecf46dab51d66fcdddc156f41ed07e580a696a38ac61d48f',
  },
  {
    name: 'libiconv',
    version: '1.15',
    library: 'libiconv-2.dll',
    url: 'https://ftp.gnu.org/pub/gnu/libiconv/libiconv-1.15.tar.gz',
    sha256: 'ccf536620a45458d26ba83887a983b96827001e92a13847b45e4925cc8913178',
  },
];

/**
 * The notices that EDB's bundled-libraries.txt lacks, or gives without the copyright lines, each from
 * the source of the version in the package. `comment` takes only that comment out of a source file.
 */
export const NOTICE_SOURCES = [
  {
    title: 'ICU 67.1 (icudt67.dll, icuin67.dll, icuuc67.dll)',
    url: 'https://raw.githubusercontent.com/unicode-org/icu/release-67-1/icu4c/LICENSE',
    sha256: '25e21013a7bc2fad735e28c5278a120e4c7f1c327c8c8b9b4df1751748cddbb2',
    file: 'icu-67.1-LICENSE',
  },
  {
    title: 'Zstandard 1.6.0 (libzstd.dll)',
    url: 'https://raw.githubusercontent.com/facebook/zstd/v1.6.0/LICENSE',
    sha256: '7055266497633c9025b777c78eb7235af13922117480ed5c674677adc381c9d8',
    file: 'zstd-1.6.0-LICENSE',
  },
  {
    title: 'libxml2 2.15.4 (libxml2.dll)',
    url: 'https://gitlab.gnome.org/GNOME/libxml2/-/raw/v2.15.4/Copyright',
    sha256: '5d4873884a890122a4b9b20ad56ac6f7da1d796a5bfcf04a427970ac96217626',
    file: 'libxml2-2.15.4-Copyright',
  },
  {
    title: 'libxml2 2.15.4, dict.c',
    url: 'https://gitlab.gnome.org/GNOME/libxml2/-/raw/v2.15.4/dict.c',
    sha256: '2663392f29dd45eb7ad802c471e146d4f6f509e317a4938b496920b4ea0228b4',
    file: 'libxml2-2.15.4-dict.c',
    comment: 'Copyright',
  },
  {
    title: 'libxml2 2.15.4, list.c',
    url: 'https://gitlab.gnome.org/GNOME/libxml2/-/raw/v2.15.4/list.c',
    sha256: '8a04740bfd8a37f3006bfc0404aa31429e56ef991cddcd47707ce2a9b1d98506',
    file: 'libxml2-2.15.4-list.c',
    comment: 'Copyright',
  },
  {
    title: 'libxml2 2.15.4, timsort.h',
    url: 'https://gitlab.gnome.org/GNOME/libxml2/-/raw/v2.15.4/timsort.h',
    sha256: 'e05f2fd14231bb96072e2b3d14d9a5773078963730e914eb245acdf34812e5c2',
    file: 'libxml2-2.15.4-timsort.h',
    comment: 'MIT License',
  },
  {
    title: 'libxslt 1.1.45 (libxslt.dll)',
    url: 'https://gitlab.gnome.org/GNOME/libxslt/-/raw/v1.1.45/Copyright',
    sha256: '7e48e290b6bfccc2ec1b297023a1d77f2fd87417f71fbb9f50aabef40a851819',
    file: 'libxslt-1.1.45-Copyright',
  },
  {
    title: "PostgreSQL 17.12's regular expressions, by Henry Spencer (in bin/postgres.exe)",
    url: 'https://raw.githubusercontent.com/postgres/postgres/REL_17_12/src/backend/regex/COPYRIGHT',
    sha256: '5027cfe4f54842896b01ca6be28becc9a018623aaadc0f5b51350da71118cb0e',
    file: 'postgresql-17.12-regex-COPYRIGHT',
  },
  {
    title: 'Snowball 2.2.0 stemmers (lib/dict_snowball.dll)',
    url: 'https://raw.githubusercontent.com/snowballstem/snowball/v2.2.0/COPYING',
    sha256: 'f6f9e4c0e737728ca980de8595ded046d5e077017c1bb0ee05dc794a01434dae',
    file: 'snowball-2.2.0-COPYING',
  },
];

/** The DLLs in bin that are neither PostgreSQL's nor Microsoft's, and where the notice of each is. */
export const DLL_NOTICES = [
  [['icudt67.dll', 'icuin67.dll', 'icuuc67.dll'], 'ICU 67.1: upstream-notices.txt'],
  [['libcrypto-3-x64.dll', 'libssl-3-x64.dll'], 'OpenSSL: bundled-libraries.txt'],
  [['libiconv-2.dll'], 'GNU libiconv, LGPL: bundled-libraries.txt, LGPL-2.1.txt, GPL-3.0.txt'],
  [['libintl-9.dll'], 'GNU gettext, LGPL: bundled-libraries.txt, LGPL-2.1.txt, GPL-3.0.txt'],
  [['liblz4.dll'], 'LZ4: bundled-libraries.txt'],
  [['libxml2.dll'], 'libxml2: upstream-notices.txt'],
  [['libxslt.dll'], 'libxslt: upstream-notices.txt'],
  [['libzstd.dll'], 'Zstandard: upstream-notices.txt'],
  [['zlib1.dll'], 'zlib (also built into some of the programs): bundled-libraries.txt'],
];

/** The DLLs among `names` that no notice is listed for: a new library must not be shipped like that. */
export function dllsWithoutNotice(names) {
  const known = new Set(['libpq.dll', ...RUNTIME_DLLS, ...DLL_NOTICES.flatMap(([dlls]) => dlls)]);
  return names.filter((name) => /\.dll$/i.test(name) && !known.has(name.toLowerCase()));
}

/** The first C comment in `source` that has `marker` in it. */
export function commentWith(source, marker) {
  for (let at = source.indexOf('/*'); at >= 0; at = source.indexOf('/*', at + 2)) {
    const end = source.indexOf('*/', at + 2);
    if (end < 0) break;
    const comment = source.slice(at, end + 2);
    if (comment.includes(marker)) return comment;
  }
  throw new Error(`No comment with "${marker}" in it.`);
}

/** The names of the DLLs a Windows executable or DLL imports, including delay-loaded ones. */
export function peImports(bytes) {
  const pe = bytes.readUInt32LE(0x3c);
  if (bytes.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a Windows executable or library.');
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = pe + 24;
  if (bytes.readUInt16LE(optional) !== 0x20b) throw new Error('Not a 64-bit executable or library.');
  const table = optional + bytes.readUInt16LE(pe + 20);
  const map = [];
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    map.push({ address: bytes.readUInt32LE(s + 12), size: Math.max(bytes.readUInt32LE(s + 8), bytes.readUInt32LE(s + 16)), offset: bytes.readUInt32LE(s + 20) });
  }
  const offsetOf = (rva) => {
    const s = map.find((x) => rva >= x.address && rva < x.address + x.size);
    if (!s) throw new Error('The import table points outside the file.');
    return rva - s.address + s.offset;
  };
  const names = [];
  // Data directory 1 is the import table (20-byte entries, name at 12); 13 is the delay-load table.
  for (const [index, stride, nameAt] of [[1, 20, 12], [13, 32, 4]]) {
    const rva = bytes.readUInt32LE(optional + 112 + index * 8);
    if (!rva) continue;
    for (let at = offsetOf(rva); ; at += stride) {
      const name = bytes.readUInt32LE(at + nameAt);
      if (!name) break;
      const start = offsetOf(name);
      names.push(bytes.toString('latin1', start, bytes.indexOf(0, start)).toLowerCase());
    }
  }
  return names;
}

/** The imports that neither the package (`shipped`, lower-case names) nor Windows provides. */
export function missingImports(imports, shipped) {
  return imports.filter((name) => !shipped.has(name) && !WINDOWS_DLLS.has(name) && !/^(api|ext)-ms-win-/.test(name));
}

/**
 * A zip with the same bytes for the same files: entries sorted by name, one fixed date (1980-01-01),
 * no extra fields, no folder entries. `files` is a list of { name, data }.
 */
export function zipBytes(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const { name, data } of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const encoded = Buffer.from(name, 'ascii');
    const packed = deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    // Version needed, flags, method, time, date, CRC, both sizes, name length, extra length.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(stored ? 0 : 8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(encoded.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, encoded]);
    const central = Buffer.alloc(46);
    central.write('PK\x01\x02', 0, 'latin1');
    central.writeUInt16LE(20, 4);
    common.copy(central, 6);
    central.writeUInt32LE(offset, 42);
    directory.push(central, encoded);
    parts.push(local, body);
    offset += local.length + body.length;
  }
  const directorySize = directory.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** The cached download, fetched if it is missing, and refused if its hash is wrong. */
async function input({ url, sha256: expected, file }, cacheDir) {
  const dest = path.join(cacheDir, file);
  if ((await sha256(dest).catch(() => '')) === expected) return dest;
  console.log(`Downloading ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(20 * 60_000) }).catch((err) => {
    throw new Error(`Could not download ${url} (${err.cause?.message ?? err.message}). You can fetch it another way and save it as ${dest}.`);
  });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url}`);
  if (!response.url.startsWith('https://')) throw new Error(`Refused a non-https download: ${response.url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(`${dest}.partial`));
  const actual = await sha256(`${dest}.partial`);
  if (actual !== expected) {
    await rm(`${dest}.partial`, { force: true });
    throw new Error(`${file} has SHA-256 ${actual}, expected ${expected}. Nothing was packaged.`);
  }
  await rename(`${dest}.partial`, dest);
  return dest;
}

const system32 = (...parts) => path.join(process.env.SystemRoot, 'System32', ...parts);
// Windows' own tar (libarchive), which reads zip and cabinet files. Paths are given relative to
// cwd: it reads its arguments in the system code page, which may not hold the folder's name.
const tar = async (cwd, args) => (await run(system32('tar.exe'), args, { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true })).stdout;
const tarList = async (cwd, file) => (await tar(cwd, ['-tf', file])).split(/\r?\n/).filter(Boolean);

/** The cabinet files inside an installer, found by their headers. */
function cabinets(bytes) {
  const found = [];
  for (let at = bytes.indexOf('MSCF'); at >= 0; at = bytes.indexOf('MSCF', at + 4)) {
    if (at + 36 > bytes.length) break;
    const size = bytes.readUInt32LE(at + 8);
    const header = bytes.readUInt32LE(at + 4) === 0 && bytes.readUInt32LE(at + 12) === 0 && bytes[at + 24] === 3 && bytes[at + 25] === 1;
    if (header && size > 36 && at + size <= bytes.length) found.push(bytes.subarray(at, at + size));
  }
  return found;
}

/**
 * Takes the x64 runtime DLLs out of Microsoft's redistributable installer without running it: the
 * installer holds cabinets, one of which holds the cabinet with the DLLs as <name>.dll_amd64.
 */
async function extractRuntime(installer, work, into) {
  const wanted = new Set(RUNTIME_DLLS.map((n) => `${n}_amd64`));
  let number = 0;
  for (const cabinet of cabinets(await readFile(installer))) {
    const outer = path.join(work, `redist-${number++}`);
    await mkdir(outer);
    await writeFile(path.join(outer, 'outer.cab'), cabinet);
    await tar(outer, ['-xf', 'outer.cab']);
    for (const name of await readdir(outer)) {
      if (name === 'outer.cab') continue;
      const inner = path.join(outer, name);
      const handle = await open(inner);
      const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
      await handle.close();
      if (buffer.toString('latin1') !== 'MSCF') continue;
      const members = (await tarList(outer, name)).filter((m) => wanted.has(m));
      if (!members.length) continue;
      await tar(outer, ['-xf', name, ...members]);
      for (const member of members) {
        await rename(path.join(outer, member), path.join(into, member.slice(0, -'_amd64'.length)));
        wanted.delete(member);
      }
    }
  }
  if (wanted.size) throw new Error(`Not found in the Visual C++ Redistributable: ${[...wanted].join(', ')}`);
}

/** Fails unless Windows finds a valid Microsoft signature on the file. Returns its version. */
async function microsoftSigned(file) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$s = Get-AuthenticodeSignature -LiteralPath $env:SIGNED_FILE',
    '"$($s.Status)`n$($s.SignerCertificate.Subject)`n$((Get-Item -LiteralPath $env:SIGNED_FILE).VersionInfo.FileVersion)"',
  ].join('; ');
  const env = { ...process.env, SIGNED_FILE: file };
  // Windows PowerShell must not load modules from a PowerShell 7 parent's path.
  delete env.PSModulePath;
  const { stdout } = await run(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { env, windowsHide: true });
  const [status, subject = '', version = ''] = stdout.trim().split(/\r?\n/);
  if (status !== 'Valid' || !subject.includes('O=Microsoft Corporation')) {
    throw new Error(`${path.basename(file)} is not signed by Microsoft (${status}, ${subject}). Nothing was packaged.`);
  }
  return version;
}

const notice = (versions) => `Microsoft Visual C++ runtime files

${RUNTIME_DLLS.map((n) => `bin/${n} (${versions[n]})`).join('\n')}

Copyright (c) Microsoft Corporation. These files are not covered by redcolumn's licence or by
PostgreSQL's. They are unmodified files from the Microsoft Visual C++ v14 Redistributable (x64),
signed by Microsoft, and are included so that PostgreSQL runs on a computer without it. They are
distributed under the Microsoft Software License Terms for Visual Studio, which allow copying and
distributing the files on this list, unmodified:
https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution
https://visualstudio.microsoft.com/license-terms/
You may use them only with this software. You may not reverse engineer or modify them, or use them
in a way Microsoft's licence terms do not allow. They come with no warranty from Microsoft.
`;

const README = `PostgreSQL ${BUILD} for redcolumn hosting

Apart from the three Microsoft runtime files in bin, the programs and libraries here are unmodified
files from EDB's Windows x64 binaries of PostgreSQL. Much of what EDB's download holds is not
needed for hosting and has been left out.

PostgreSQL.txt             PostgreSQL itself, including bin/libpq.dll
bundled-libraries.txt      EDB's notices for libraries (it also lists some that are not included
                           here, and versions older than the ones here)
upstream-notices.txt       Notices from the sources of the versions here, for ICU, libxml2, libxslt
                           and Zstandard, and for code by others inside PostgreSQL: Henry Spencer's
                           regular expressions and the Snowball stemmers
LGPL-2.1.txt, GPL-3.0.txt  libintl-9.dll and libiconv-2.dll are GNU LGPL libraries. They are
                           separate files and may be replaced. (bundled-libraries.txt has LGPL 3.)
Microsoft-Visual-C++.txt   The three Microsoft runtime files

The other libraries in bin, and where the notice of each is:
${DLL_NOTICES.map(([dlls, where]) => `${dlls.join(', ')}\n    ${where}`).join('\n')}

The GNU source releases of the two libraries, in the versions these DLLs report, are attached to
the same release as this package:
${LGPL_SOURCES.map((s) => `${s.library}: ${s.url.slice(s.url.lastIndexOf('/') + 1)}, from ${s.url}`).join('\n')}
`;

/** Every file under `dir`, with '/' separated names relative to it. */
async function filesUnder(dir, prefix = '') {
  const found = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await filesUnder(dir, name)));
    else found.push(name);
  }
  return found;
}

/** Copies what hosting needs from the unpacked EDB zip into `out`. */
async function trim(source, out) {
  const bin = path.join(source, 'bin');
  const inBin = new Map((await readdir(bin)).map((n) => [n.toLowerCase(), n]));
  const libraries = [];
  for (const name of await readdir(path.join(source, 'lib'))) {
    if (!name.toLowerCase().endsWith('.dll') || UNUSED_ADDONS.test(name)) continue;
    // The Perl, Python and Tcl languages need their interpreters installed, so they are left out.
    if (!peImports(await readFile(path.join(source, 'lib', name))).some((d) => /^(perl|python|tcl)/.test(d))) libraries.push(name);
  }
  await mkdir(path.join(out, 'bin'), { recursive: true });
  await mkdir(path.join(out, 'lib'), { recursive: true });
  for (const name of libraries) await cp(path.join(source, 'lib', name), path.join(out, 'lib', name));

  const needed = new Set(EXECUTABLES);
  const queue = [...EXECUTABLES.map((n) => path.join(bin, n)), ...libraries.map((n) => path.join(source, 'lib', n))];
  while (queue.length) {
    for (const imported of peImports(await readFile(queue.pop()))) {
      const name = inBin.get(imported);
      if (!name || needed.has(name)) continue;
      needed.add(name);
      queue.push(path.join(bin, name));
    }
  }
  // ICU loads its data library itself, so no import table names it.
  for (const [lower, name] of inBin) if (/^icudt\d+\.dll$/.test(lower)) needed.add(name);
  for (const name of needed) await cp(path.join(bin, name), path.join(out, 'bin', name));

  // locale holds translations of the programs' messages; without it they are in English.
  const share = path.join(source, 'share');
  await cp(share, path.join(out, 'share'), {
    recursive: true,
    filter: (p) => !/^(doc|man|locale)([\\/]|$)/.test(path.relative(share, p)) && !UNUSED_ADDONS.test(path.basename(p)),
  });

  const extensions = path.join(out, 'share', 'extension');
  const names = await readdir(extensions);
  const controls = [];
  for (const name of names.filter((n) => n.endsWith('.control'))) controls.push({ name, text: await readFile(path.join(extensions, name), 'utf8') });
  for (const extension of unshippedExtensions(controls, new Set(libraries.map((n) => n.toLowerCase())))) {
    for (const name of names.filter((n) => n === `${extension}.control` || n.startsWith(`${extension}--`))) await rm(path.join(extensions, name));
  }
}

/** Fails if anything in the package imports a DLL that will not be there on a clean PC. */
export async function checkImports(dir) {
  const programs = (await filesUnder(dir)).filter((n) => /\.(exe|dll)$/i.test(n));
  // Only bin counts: Windows looks beside the program (postgres.exe), not beside the library.
  const shipped = new Set(programs.filter((n) => n.startsWith('bin/')).map((n) => path.posix.basename(n).toLowerCase()));
  const problems = [];
  for (const name of programs) {
    const missing = missingImports(peImports(await readFile(path.join(dir, name))), shipped);
    if (missing.length) problems.push(`${name} needs ${missing.join(', ')}`);
  }
  if (problems.length) throw new Error(`These DLLs are neither in the package nor part of Windows:\n${problems.join('\n')}`);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Run this on Windows: it uses Windows tar and checks Microsoft signatures.');
  const flag = process.argv.indexOf('--out');
  if (flag >= 0 && !process.argv[flag + 1]) throw new Error('--out needs a folder.');
  // release/ is ignored by git and is not part of the installer (electron-builder.yml).
  const outDir = path.resolve(flag >= 0 ? process.argv[flag + 1] : path.join(import.meta.dirname, '..', 'release', 'host-postgres'));
  const cacheDir = path.join(outDir, 'cache');
  await mkdir(cacheDir, { recursive: true });
  const files = {};
  for (const [key, spec] of Object.entries(INPUTS)) files[key] = await input(spec, cacheDir);

  const work = makeTempDir('redcolumn-postgres-');
  try {
    const source = path.join(work, 'source');
    await mkdir(source);
    console.log('Unpacking PostgreSQL');
    await cp(files.postgres, path.join(source, 'postgres.zip'));
    const members = ['bin', 'lib', 'share', 'server_license.txt', 'commandlinetools_3rd_party_licenses.txt'].map((n) => `pgsql/${n}`);
    await tar(source, ['-xf', 'postgres.zip', ...members]);

    const stage = path.join(work, 'package');
    await trim(path.join(source, 'pgsql'), stage);
    await extractRuntime(files.vcRedist, work, path.join(stage, 'bin'));
    const versions = {};
    for (const name of RUNTIME_DLLS) versions[name] = await microsoftSigned(path.join(stage, 'bin', name));
    console.log(`Visual C++ runtime, signed by Microsoft: ${RUNTIME_DLLS.map((n) => `${n} ${versions[n]}`).join(', ')}`);

    const licenses = path.join(stage, 'licenses');
    await mkdir(licenses);
    await cp(path.join(source, 'pgsql', 'server_license.txt'), path.join(licenses, 'PostgreSQL.txt'));
    await cp(path.join(source, 'pgsql', 'commandlinetools_3rd_party_licenses.txt'), path.join(licenses, 'bundled-libraries.txt'));
    // The GNU licence texts are kept in the repository (gnu.org does not always answer). A Windows
    // checkout may have given them CRLF endings, which would change the package's bytes.
    for (const [from, to] of [['gpl-3.0.txt', 'GPL-3.0.txt'], ['lgpl-2.1.txt', 'LGPL-2.1.txt']]) {
      const text = await readFile(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'notices', from), 'utf8');
      await writeFile(path.join(licenses, to), text.replaceAll('\r\n', '\n'));
    }
    await writeFile(path.join(licenses, 'Microsoft-Visual-C++.txt'), notice(versions));
    await writeFile(path.join(licenses, 'README.txt'), README);

    const upstream = [];
    for (const spec of NOTICE_SOURCES) {
      const text = await readFile(await input(spec, cacheDir), 'utf8');
      const body = (spec.comment ? commentWith(text, spec.comment) : text).replaceAll('\r\n', '\n').trimEnd();
      upstream.push(`==================\n${spec.title}\n${spec.url}\n==================\n\n${body}\n`);
    }
    await writeFile(path.join(licenses, 'upstream-notices.txt'), upstream.join('\n'));

    await checkImports(stage);
    const unnoticed = dllsWithoutNotice(await readdir(path.join(stage, 'bin')));
    if (unnoticed.length) throw new Error(`No notice is listed for: ${unnoticed.join(', ')}`);

    const entries = [];
    for (const name of await filesUnder(stage)) entries.push({ name, data: await readFile(path.join(stage, name)) });
    const list = fileList(entries);
    entries.push({ name: FILE_LIST, data: list });
    const long = entries.find((e) => e.name.length > LONGEST_NAME);
    if (long) throw new Error(`${long.name} is longer than the app allows for (${LONGEST_NAME} characters).`);
    console.log(`Zipping ${entries.length} files`);
    const zip = zipBytes(entries);
    const dest = path.join(outDir, PACKAGE_NAME);
    await writeFile(dest, zip);
    console.log(`\n${dest}`);
    console.log(`build:         ${BUILD}`);
    console.log(`size:          ${(await stat(dest)).size}`);
    console.log(`installedSize: ${entries.reduce((sum, e) => sum + e.data.length, 0)}`);
    console.log(`sha256:        ${await sha256(dest)}`);
    console.log(`filesSha256:   ${createHash('sha256').update(list).digest('hex')}`);
    console.log('\nAttach these LGPL source archives to the same release as the package (their licence requires it):');
    for (const { name, version, url, sha256: hash } of LGPL_SOURCES) console.log(`  ${name} ${version}  ${url}\n    sha256 ${hash}`);
    console.log('\nNothing was published. POSTGRES_PACKAGE in apps/desktop/src/host/package.ts must match these.');
  } finally {
    removeTempDir(work);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
