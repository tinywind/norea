# Filesystem metadata v1

## Contract

`contents/<pluginId>/<novelId>/novel.json` is the authoritative, portable description
of a work, including its saved chapter catalog. Recovery caches the catalog in
SQLite and matches completed chapter files by their source chapter numbers.
The app database retains queryable metadata as a rebuildable cache. Files win
when cache and disk differ. Ordinary content synchronization does not embed
reading progress, bookmarks, or library membership in work metadata. Library
membership and locally imported works stay device-local; categories, reading
progress, bookmarks, resumes, and remote chapter compositions remain local
unless the separate Shared user changes feature is explicitly enabled.
Database changes use ordered migrations and preserve existing rows.
A version/checksum error preserves the database and stops opening it.
Both applications use metadata schema v1 and API/package version 1 without
previous-format readers. The server upgrades supported additive extension tables
in place and rejects an incompatible base schema rather than rewriting it. The
independent source-plugin API remains 0.2.

The work identity stores the plugin ID, the plugin-owned `novelId`, and its source path without the base URL,
for example `/novel/123456`. Absolute HTTP URLs, protocol-relative URLs, and
`norea-folder:` work identities are invalid. Existing folders without valid
`novel.json` are skipped by the content server; no title or work URL is guessed.
Chapter folders named `<number>` are discovered from completed
`content.html` or `content.pdf` files. A nonempty final body remains readable
even when a media manifest is incomplete or malformed, or a partial artifact
remains. Server package completeness is checked separately. A matching cached
chapter keeps its exact
source path, ID, source title, and reading state. Without a cached match, the
chapter receives a local `norea-folder:<number>` path; source refresh can resolve
that chapter path by an unambiguous chapter number. Work metadata refresh does
not delete source chapters that have not been downloaded.

SQLite also stores rebuildable metadata fingerprints and chapter directory
mappings through the Rust host (`src-tauri/src/db/work_metadata.rs` and
`src-tauri/src/db/tx.rs`). Normal startup loads these mappings without rereading
all work files. An uninitialized cache, explicit rescan, or failed-write
recovery reads the authoritative files in per-work Rust transactions so
foreground reads are not blocked by storage inspection. Changes made outside the
app require a rescan; writes check the previous file fingerprint to avoid
overwriting external edits.

Before a SQLite transaction changes a work document or cover, the host writes
its previous bytes and the intended content digest beside the app database in
`norea.db.metadata-undo`. SQLite records the publication token in the same
commit as the domain changes. Opening the database or starting the next writer
discards committed records and replays uncommitted records in reverse order.
If a file has changed independently, recovery preserves it and the undo record.
Make the original storage folder available and retain copies of both versions
before resolving a conflict. This protocol covers application process exit
during metadata publication. It does not guarantee survival of device power
loss or govern chapter payloads, merge journals, or full-device restore.

Readers require `identity.pluginId`, `identity.novelId`, `identity.novelPath`, and `novel.name`.
`schemaVersion` defaults to 1 when absent; an explicit unsupported version is
rejected. Other missing values default to null, with `isLocal` defaulting to false
and `chapters` defaulting to an empty map.
Unknown fields are ignored and omitted on write and transfer. Present supported
fields must have valid types, and cover filenames must stay within the work folder.
The normalized document written by the app and server is:

```typescript
interface NovelMetadataV1 {
  schemaVersion: 1;
  identity: { pluginId: string; novelId: string; novelPath: string };
  novel: {
    name: string;
    author: string | null;
    artist: string | null;
    summary: string | null;
    status: string | null;
    genres: string | null;
    rating: number | null;
    isLocal: boolean;
  };
  cover: { fileName: string; contentType: string | null } | null;
  chapters: Record<string, string>;
}
```

`rating` preserves the plugin rating on a zero-to-five scale; it is null when
absent. `status` preserves source text. `totalPages` controls chapter pagination
and is not work metadata. Chapter directories are safe child names and are never
interpreted as source URLs. Numeric database IDs stay in the local cache.
`cover.fileName` is a safe work-local `cover.<extension>` filename. Cover bytes
live beside `novel.json`. The app does not generate or read `cover.json`.
Source cover URLs remain in the app DB cache for source browsing and downloading
missing covers; they are not written to this document or sent to the server.
Local cover data URLs are also cache-only.
Media `manifest.json` remains a separate chapter-media inventory.
Text-only chapters do not require that media inventory.
Backup validates stored media entries against the archive's filenames and uses
the archive's uncompressed sizes for byte limits. It does not trust or require
the download checkpoint's `complete` property or cached per-image byte counts.
Remote-only media entries remain ineligible for complete offline backup.

Metadata is written atomically through a temporary sibling file and rename.
Identical metadata and cover bytes do not trigger file writes.
The metadata document has no update timestamp. `chapters` maps canonical numeric
source chapter keys to exact titles, including fractional chapter numbers. The
app writes this map after source metadata fetches. For local works, local import,
chapter edits, deletion, and reordering publish the current chapter titles instead.
For source works, the first fetch retrieves the full list and incremental fetches
merge titles without dropping earlier entries. Downloads, download deletions,
and reading changes never regenerate a source work's chapter map.
Restoring a backup creates the complete cached catalog, then marks only discovered
completed chapter files as downloaded. Completed folders missing from the catalog
are still recovered. Source chapter URLs are not stored in this map; a source
refresh resolves them after recovery before incremental updates can resume.
Cache writes must not silently overwrite newer files during startup/rebuild.
Invalid local metadata is skipped with a path-only warning during scans; valid
works still load. Storage access errors and duplicate valid work identities
remain errors. Updates require matching plugin ID and work path. Scans never rewrite source
documents; publication writes only the normalized current fields.
Invalid metadata is never converted into an empty work. Identity,
directory traversal, and size limits are
validated at both import boundaries. Storage uses `contents/<pluginId>/<novelId>/<chapterNumber>/` in both applications.
The plugin supplies a stable, unique `novelId` for each work; the host neither
hashes it nor derives it from the source path or title. IDs must be portable
single directory names of at most 240 UTF-8 bytes. Hidden names, control
characters, path separators, Windows reserved names, trailing dots or spaces,
and unfinished-file suffixes are rejected. Reusing an ID for another source
path or changing a saved work's ID is rejected.
Titles remain in `novel.json`; recovery uses its chapter catalog for titles and
uses the chapter number when the catalog has no title. Chapter directory names
are canonical nonnegative decimal numbers, including fractions. A chapter with
no source number uses its positive position. Renaming a title leaves the path
unchanged.

## User overrides

Values the user sets for a work live in a sibling `override.json`, apart from
`novel.json`, so a new-chapter check, a source refresh, or a metadata install
never changes them:

```typescript
interface WorkOverrideV1 {
  schemaVersion: 1;
  identity: { pluginId: string; novelId: string; novelPath: string };
  fields: Record<string, { value: string | number | boolean | null; updatedAt: number }>;
}
```

Editable metadata fields live under `fields`: `name`, `author`, `artist`,
`summary`, `genres`, `status` (canonical `NovelStatus` strings: `Ongoing`,
`Completed`, `Cancelled`, `On Hiatus`), and `cover` (`cover.override.<ext>` where `<ext>` is one of
`avif|bmp|gif|img|jpg|jpeg|png|svg|webp`). Setting any field to `null` follows
the source metadata again while retaining the `null` entry so the reset reaches
other devices. Legacy `completed` entries (`true`/`false`/`null`) upgrade on read
and via SQLite migration v14 into canonical `status` entries. Setting or
clearing `cover.override.<ext>` never deletes the original source `cover.<ext>`
file. Field names this version does not know are kept as they are. When two
copies differ, each field takes the value with the later `updatedAt`, and an
equal time keeps the stored one. The app keeps the fields in the
`novel_override` table and derives the identity from the work; the file is
written only for a work whose `novel.json` has been published.

A content server that advertises `workOverrideVersion: 1` stores one override
per work beside its `novel.json`. A server advertising
`workOverrideCoverVersion: 1` also stores and serves `cover.override.<ext>` via
`/api/v1/works/:id/override/cover`, while keeping `GET /api/v1/works/:id/cover`
restricted to the original source cover and projecting effective overridden
metadata and cover onto `/api/v1/catalog/works`. The app sends changed overrides
and reads the ones changed on the server during content sync, and reads a work's
override when the work is installed or opened. Without those capabilities the
override stays on the device.

## Server and synchronization

The work ID is SHA-256 of `JSON.stringify([pluginId, novelPath])`, matching the
current chapter file identity. Chapter transfers use original files with
packageVersion 1 and layout `chapter-files`. Work metadata and cover transfer independently of chapter
downloads so catalog-only works display their covers in the app.

- `PUT /api/v1/works/:id`: device-authenticated JSON upsert of NovelMetadataV1.
- `GET /api/v1/works?after=0&limit=100`: `{items, cursor, hasMore}` incremental
  work catalog. Items are `{id, sequence, metadata, hasCover}`.
- `GET /api/v1/works/:id`: one work catalog item.
- `PUT /api/v1/works/:id/cover`: device-authenticated raw image bytes; the
  work's metadata supplies the filename. Maximum cover size is 10 MiB.
- `GET /api/v1/works/:id/cover`: image bytes, using the normal read policy.
- `GET /api/v1/admin/works?search=&offset=0&limit=50`: console-authenticated
  `{items, total}`; `chapterCount` counts catalog entries and `downloadedChapters`
  counts available server copies. Summary metadata omits the chapter map;
  the Metadata action fetches the full work document on demand.
- `GET /api/v1/admin/works/:id/cover`: console-authenticated image bytes.
- `GET /api/v1/admin/works/:id/chapters?search=&offset=0&limit=50`:
  console-authenticated saved chapter catalog with available server entries
  containing only `id` and `fileBytes`. Inspect fetches the full chapter details.
  Chapters without stored bodies have a null entry and cannot be deleted or read.

Metadata and covers are stored in plugin-owned ID folders. SQLite indexes these
files and keeps durable change cursors; the files can rebuild the work catalog.
Metadata-only works are valid. Covers update the work change cursor as well.
The sync client records local metadata/cover fingerprints and its remote work
cursor. Content sync never sends personal reading state; the separate user-state
protocol owns that data. Conflict handling preserves pending local edits instead
of overwriting them with an earlier remote snapshot.
Chapter catalog pages update the package index without rewriting work files.
Full work metadata comes from the work catalog. A work must be installed before
its chapter packages; a package cannot reconstruct missing work metadata.

Folder scanning requires the essential fields in novel.json and does not consult
an app database. A cover descriptor is optional: readers discover nonempty
`cover.jpg`, `cover.png`, and other supported image files directly in the work
folder. An existing declared image takes priority; otherwise filename order
selects a cover. The saved catalog supplies chapter titles; chapter folders
determine file availability. Uploading a smaller catalog preserves previously
known titles. Deleting a chapter copy leaves the work catalog unchanged.
It registers the work and cover even when no complete chapter is present. It
scans completed chapter folders independently of the work document. Invalid or
missing metadata is not replaced by database guesses. Existing user folders
remain read-only scan inputs.

## Console

Content opens as a responsive work-cover grid with a grid/list toggle, search,
chapter counts, and Metadata and Delete actions. A work opens its chapter list
with file availability for each catalog chapter. Available copies have Inspect
and Delete actions; missing copies show Not backed up. Metadata is shown as readable fields plus its full JSON;
missing covers have a stable placeholder. Image requests use console auth without
putting session tokens in URLs. Existing console styles and accessibility apply.
