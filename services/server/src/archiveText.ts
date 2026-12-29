// The SQL that `pg_restore --data-only` takes from an archive as it stands. `pg_restore --list` does not
// show it, so it is read from the table of contents of pg_dump's custom format (pg_backup_archiver.c,
// ReadHead and ReadToc), versions 1.14 to 1.16.
import { open } from 'node:fs/promises';

export interface ArchiveEntry {
  kind: string;
  /** `defn` */
  definition: string;
  copy: string;
}

/** The table of contents of a database of ours is a small part of this. */
const HEAD_BYTES = 16 * 1024 * 1024;

export class UnreadableArchive extends Error {}

/** The entries of the table of contents, in order. Rejects anything it does not understand. */
export function parseArchiveEntries(head: Buffer): ArchiveEntry[] {
  let at = 0;
  const bytes = (count: number): Buffer => {
    if (count < 0 || at + count > head.length) throw new UnreadableArchive('cut short');
    at += count;
    return head.subarray(at - count, at);
  };
  const byte = () => bytes(1)[0]!;
  if (bytes(5).toString('latin1') !== 'PGDMP') throw new UnreadableArchive('not an archive');
  const [major, minor] = [byte(), byte()];
  byte();
  if (major !== 1 || minor < 14 || minor > 16) throw new UnreadableArchive('a version this does not read');
  const intSize = byte();
  const offsetSize = byte();
  const format = byte();
  if (intSize < 1 || intSize > 6 || format !== 1) throw new UnreadableArchive('not the custom format');
  const int = () => {
    const negative = byte() !== 0;
    const value = bytes(intSize).readUIntLE(0, intSize);
    return negative ? -value : value;
  };
  const text = () => {
    const length = int();
    return length < 0 ? null : bytes(length).toString('utf8');
  };

  // The compression, when it was made, and the versions that made it.
  if (minor >= 15) byte();
  else int();
  for (let i = 0; i < 7; i++) int();
  for (let i = 0; i < 3; i++) text();

  const count = int();
  if (count < 0 || count > 100_000) throw new UnreadableArchive('too many entries');
  return Array.from({ length: count }, () => {
    int(); // dumpId
    int(); // hadDumper
    text(); // tableoid
    text(); // oid
    text(); // tag
    const kind = text() ?? '';
    int(); // section
    const definition = text() ?? '';
    text(); // dropStmt
    const copy = text() ?? '';
    text(); // namespace
    text(); // tablespace
    text(); // tableam
    if (minor >= 16) int(); // relkind
    text(); // owner
    text(); // withOids
    while (text() !== null); // dependencies
    byte(); // whether the offset of the data is known
    bytes(offsetSize);
    return { kind, definition, copy };
  });
}

export async function readArchiveEntries(file: string): Promise<ArchiveEntry[]> {
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(Math.min((await handle.stat()).size, HEAD_BYTES));
    let read = 0;
    while (read < head.length) {
      const { bytesRead } = await handle.read(head, read, head.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return parseArchiveEntries(head.subarray(0, read));
  } finally {
    await handle.close();
  }
}

// An identifier as pg_dump writes one: bare, or quoted on one line.
const COPY = /^COPY public\.(?:[a-z_][a-z0-9_$]*|"(?:[^"\r\n]|"")+") \((?:[a-z_][a-z0-9_$]*|"(?:[^"\r\n]|"")+")(?:, (?:[a-z_][a-z0-9_$]*|"(?:[^"\r\n]|"")+"))*\) FROM stdin;\n$/;
const SETVAL = /^SELECT pg_catalog\.setval\('public\.[a-z_][a-z0-9_$]*', \d+, (?:true|false)\);\n$/;

/** Each kind whose text is run, with the only form pg_dump writes it in. */
const FORMS: Record<string, { definition: RegExp; copy: RegExp }> = {
  ENCODING: { definition: /^SET client_encoding = '[A-Z0-9_]+';\n$/, copy: /^$/ },
  STDSTRINGS: { definition: /^SET standard_conforming_strings = 'on';\n$/, copy: /^$/ },
  SEARCHPATH: { definition: /^SELECT pg_catalog\.set_config\('search_path', '', false\);\n$/, copy: /^$/ },
  'TABLE DATA': { definition: /^$/, copy: COPY },
  'SEQUENCE SET': { definition: SETVAL, copy: /^$/ },
};

/** Whether every text that a load of the data would run is as pg_dump writes it. */
export function writtenByPgDump(entries: readonly ArchiveEntry[]): boolean {
  return entries.every(({ kind, definition, copy }) => {
    const form = Object.hasOwn(FORMS, kind) ? FORMS[kind]! : undefined;
    // A schema entry's definition is not run by a data-only load, and pg_dump gives none a COPY.
    return form ? form.definition.test(definition) && form.copy.test(copy) : copy === '';
  });
}
