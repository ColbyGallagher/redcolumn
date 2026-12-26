# Format of the encrypted backups of a hosted workspace

Version 1. This is enough to write a reader. The writer is in `apps/desktop/src/host`. Test vectors are in
`apps/desktop/test/backup-vectors.json`, made by `apps/desktop/test/make-backup-vectors.mjs`, which
follows this document using only `node:crypto` and none of the app's code.

All integers are unsigned and big-endian. Hex is lower case. `||` joins bytes. Text is ASCII unless said.
Keys, salts, ids and digests go into HKDF, HMAC and `||` as raw bytes, not as hex, except where a text is
spelled out.

## Folder

```text
redcolumn-backup-<first 8 hex characters of the repository id>/
  repo.json
  objects/<first 2 characters of the name>/<object name>
  snapshots/<snapshot name>
  snapshots/repo.json            the second copy of repo.json
```

**One repository has one writer:** the host that made it. Its writers are not coordinated with each other.
A host restored on another computer does not go on writing to the repository it came from. It makes a new
one, with a new backup key and id, in a folder of its own, wrapped with the same recovery key.

Files named `.rcbk-tmp-<32 hex>` are unfinished writes and are never read. Anything else is not part of
the backup: a reader ignores it, and a writer neither changes nor deletes it.

Names use only digits, lower-case hex, `-`, and the `T` and `Z` of times, so they are the same on file
systems that ignore case. No file is longer than about 1 GiB, so FAT32 can hold them. Reading
depends on no file times.

## Keys

`HKDF(ikm, salt, label)` is HKDF with SHA-256 (RFC 5869), 32 bytes of output, and the info string
`redcolumn-backup v1 <label>`.

| Key | Is | Kept |
|---|---|---|
| backup key `B` | 32 random bytes | on the host, and wrapped in `repo.json` |
| recovery key `R` | 20 random bytes | by the person |
| `repoId` | 16 random bytes, not secret | `repo.json` |
| name key | `HKDF(B, repoId, "name")` | derived |
| repo MAC key | `HKDF(B, repoId, "repo")` | derived |
| file key | `HKDF(B, repoId \|\| salt, "file")`: the 16 id bytes, then the 32 salt bytes from the file's header | derived, one per file |
| wrapping key | `HKDF(R, wrapSalt, "wrap")` | derived |

## Recovery key

`R` is 160 bits: 32 characters of Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), taking 5 bits at
a time from the most significant bit of the first byte. They are followed by a check group: the first 4
characters (20 bits), encoded the same way, of `SHA-256("redcolumn recovery key check v1" || R)`. It is
shown as 9 groups of 4 joined with `-`.

When reading what a person typed: ignore white space and dashes, take letters in either case, and read
`O` as `0` and `I` and `L` as `1`. `U` and every other character are mistakes. The check group finds all
but about one typing mistake in a million. It protects nothing: a wrong key also fails to unwrap.

## repo.json

There are two identical copies, `repo.json` and `snapshots/repo.json`, so that one damaged file does not lose
the backups. The host keeps the text too. Each is UTF-8 JSON, at most 4096 bytes:

| Field | Value |
|---|---|
| `version` | the number `1` |
| `repoId` | hex, 16 bytes |
| `kdf` | `"hkdf-sha256"` |
| `wrapSalt` | hex, 32 bytes, random |
| `wrappedKey` | hex of `nonce (12) \|\| ciphertext (32) \|\| tag (16)`: AES-256-GCM of `B` under the wrapping key, random nonce, associated data `redcolumn-backup:1:<repoId>:hkdf-sha256` |
| `mac` | hex of `HMAC-SHA-256(repo MAC key, signed)` |
| `sha256` | hex of `SHA-256(signed)` |

`signed` is the ASCII text `1:<repoId>:hkdf-sha256:<wrapSalt>:<wrappedKey>`, with the values in hex as in the
fields. A copy is *intact* when every field has the form above and `sha256` matches; any other is damaged
and ignored.

With the recovery key: for each intact copy, unwrap `B` and check `mac`, and keep those that pass both. If
their backup keys or repository ids differ, the copies are of two repositories: stop and say so. If none
passes and an intact copy refused the recovery key, the key is wrong; otherwise the copies are damaged. With `B`: take a copy whose `mac` matches,
preferably the one equal to the text the host kept.

A writer replaces a copy that does not match its key with a good one, one file at a time, each complete or
not at all.

## Sealed files

Objects and snapshots have one layout:

```text
"RCBK" (4) || version (1) = 0x01 || type (1) || salt (32) || chunk 0 || chunk 1 || ...
```

`type` is `0x01` for an object and `0x02` for a snapshot. `salt` is random for each file written.

The content is cut into chunks of 1,048,576 bytes; only the last may be shorter, and only empty content
has an empty chunk (one, so a file always has at least one chunk). Each chunk is stored as
`ciphertext || tag (16)` under AES-256-GCM with the file key and:

- nonce: 4 zero bytes `||` chunk number (8 bytes, from 0). A file key encrypts one file, so no nonce repeats;
- associated data: the 38 header bytes `||` length of the name (2) `||` the name `||` chunk number (8) `||`
  `0x01` for the last chunk, else `0x00`.

The *name* is the object name or the snapshot name, so a renamed or swapped file does not open. The last
chunk is the one that ends the file. A file cut short at a chunk boundary ends with a chunk marked
`0x00` and does not open; one with anything added does not either. A reader refuses a version above 1
as newer, and any other version but 1 as damaged.

A file holding `n` bytes is exactly `38 + n + 16 * max(1, ceil(n / 1048576))` bytes long. Refuse any
other length before reading it.

## Objects

The name of the object holding content `c` is `hex(HMAC-SHA-256(name key, SHA-256(c)))`. The same content
is stored once, and the name says nothing about it without the key (its length does: see below). A reader decrypts and then checks
that the content gives the name.

A file of more than 1 GiB (1,073,741,824 bytes) is stored as several objects, one for each 1 GiB part in
order, each named after its own content.

## Snapshots

One snapshot is one backup. It is written after every object it names. Its name is
`YYYYMMDDTHHMMSSZ-<16 random hex>` (UTC); a name whose time does not exist is not a snapshot's. Its content is
UTF-8 JSON, at most 384 MiB:

```jsonc
{
  "version": 1,                                  // 2 when the manifest lists files left out
  "createdAt": "2030-01-02T03:04:05.000Z",      // the second in the file name
  "kind": "scheduled",                           // or "manual", "before-update"
  "manifest": "{ ... }",                         // the text of runBackup's manifest.json
  "parts": {                                     // for each SHA-256 in that manifest
    "<sha256 of a file>": [{ "object": "<name>", "size": 123 }]
  },
  "settings": { "NAME": "value" }                // what the host needs to restore itself
}
```

The values of `settings` are strings. Their names are the host's own: the format requires none, and a reader
hands them all back as they are. What a host needs to be restored is for the host that writes them to define.

The manifest is JSON of at most 192 MiB and 600,000 files:

| Field | Value |
|---|---|
| `version` | the number `1`, or `2` with `lost`, `unreadable` or both |
| `database` | `{ "file": "database.dump", "sha256": "<hex>", "sizeBytes": <number> }` |
| `blobs` | a list of `{ "path": "<relative path with />", "sha256": "<hex>", "sizeBytes": <number> }` |
| `lost` | version 2 only: the same, for files that had no good copy anywhere. Absent or not empty |
| `unreadable` | version 2 only: the same, for files that could not be read when the backup was made. Absent or not empty |

## Files left out

A file the database lists can be gone for good, not good on the disk and in no backup, or there and not
readable now. The backup is then made without it. Its entry is in `lost` or `unreadable` and not in `blobs`, the snapshot has no `parts` for it, and both the
snapshot and its manifest are version 2, so that a reader without this refuses the backup as newer rather
than restore it as if complete. A version 2 snapshot with a version 1 manifest, or the other way round, is
damaged. A version 2 manifest names at least one file. No path in `lost` or `unreadable` is one in `blobs` or in the
other, and no content is both in `blobs` and left out. A backup with every file is version 1.

To restore: write the file in `manifest.database.file` (`database.dump`) and every entry of
`manifest.blobs` under `blobs/` at its `path`, each from the objects in `parts[sha256]` joined in order; check
each against its `sizeBytes` and `sha256`; then write `manifest.json` with exactly the text of `manifest`,
last. The result is a folder that `redcolumn-admin restore` accepts if it is version 1. It refuses version 2;
the app restores it and says which projects and documents miss a file.

A reader treats the manifest as untrusted input: it refuses absolute paths, `..`, backslashes, characters
and names that Windows does not allow, and two paths that differ only in case.

## Versions and unknown fields

`version` in `repo.json`, and the version byte of a sealed file, are 1. A snapshot and its manifest are 1, or
2 as above. A reader does not guess at a file with a higher number than it knows.

- `repo.json`: a copy with a higher `version` is not used. The other copy is, if it is version 1 and fits.
  With no usable copy the repository is reported as from a newer version. A writer that finds a newer copy
  writes and removes nothing: no backup, clean-up or removal.
- A snapshot, its manifest, or a snapshot file's version byte: that backup is reported as from a newer
  version and is not restored. The others are not affected. A clean-up removes no object, since it cannot
  tell what that backup needs.
- An object's version byte: the backups that need it cannot be restored by this reader. In a version 1
  repository a check counts it as damaged, and the next backup that has the content writes it again. So a
  later format that a version 1 writer must leave alone raises `version` in `repo.json`.

A reader ignores fields it does not know, in `repo.json`, a snapshot, its parts and the manifest. Unknown
fields of `repo.json` are not covered by `mac` or `sha256`. A change that a version 1 reader must not ignore
raises the version.

## What this protects, and what it does not

Without `B` or `R`, someone who has the folder sees the number of files, their exact sizes, and when they
were written. They cannot read them, or change them without it being noticed. Sizes are not hidden, and there
is no padding: someone who already has candidate documents can tell, by matching lengths, which of them are
probably stored, and from the times, when they were added.

It cannot tell that something whole was taken away or put back: deleting the newest snapshot, or restoring
an earlier copy of the folder, gives a folder that is valid and older. A copy of `repo.json` and the
recovery key for it give `B`, so showing a new recovery key does not take reading rights away from someone
who kept both.
