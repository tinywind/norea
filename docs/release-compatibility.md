# Release and data compatibility

This document defines the current compatibility policy for Norea 0.2. It is a
contract for maintainers, not a history of how individual features were built.

## App database

The SQLite schema is persistent user data.

- src-tauri/src/schema.sql is the immutable version-1 baseline.
- Later changes are appended as ordered SQL migrations and registered with a
  strictly increasing version.
- Applied migration SQL and checksums are never rewritten.
- Unknown versions, checksum mismatches, invalid migration history, and failed
  migrations stop database opening without deleting the database or sidecars.
- Migrations preserve library membership, categories, plugins, chapters,
  reading state, downloads, queues, and sync state unless an explicitly approved
  migration says otherwise.
- Runtime startup may rebuild caches from authoritative files, but schema changes
  never use opportunistic runtime DDL.
- Newly initialized databases configure `PRAGMA auto_vacuum = INCREMENTAL` before
  applying migrations. Existing databases convert to `INCREMENTAL` once on open
  after migration validation succeeds (`PRAGMA auto_vacuum = INCREMENTAL` via a
  verified disk-backed `VACUUM INTO` swap), and maintenance pruning reclaims
  freed pages and WAL frames via `PRAGMA incremental_vacuum` and
  `PRAGMA wal_checkpoint(TRUNCATE)`.

The current migration set extends through 0021_work_metadata_commit.sql.

## Filesystem metadata

Work metadata uses filesystem schema version 1. The authoritative work document is
contents/<pluginId>/<novelId>/novel.json and the current contract is defined in
[filesystem-metadata-v1.md](filesystem-metadata-v1.md).

Unsupported explicit metadata versions are rejected. Recovery does not guess
portable identities from titles or local database IDs.

User-set work metadata uses override schema version 1 in a sibling
contents/<pluginId>/<novelId>/override.json (and optional sibling
cover.override.<ext> alongside preserved source cover.<ext>). Source refreshes
and metadata installs never change it. Recovery merges a stored file into the app
database per field by edit time (automatically upgrading legacy `completed`
entries to canonical `status` and skipping unbacked `cover.override.<ext>`) and
skips an invalid, oversized, or foreign file without failing the work.

## Chapter content

Current chapter storage uses the original chapter body plus optional manifest.json
and media.zip. Content-server packageVersion 1 and chapter-files layout are the
supported transfer format.

Incomplete media is represented explicitly. Existing readable body content is not
discarded merely because media is incomplete.

## Portable backup

The portable app backup format is version 7 (chapter reading state uses the
single `progress` percentage model without a separate `unread` boolean).

A portable backup contains app/library state and download metadata but not the
downloaded chapter bodies themselves. Restore rechecks the selected content folder
so download flags match files that actually exist.

Device credentials, server authentication keys, VPN secrets, and storage-folder
permissions are not portable backup state.

Older portable manifest versions that the current parser does not support are
rejected instead of being silently reinterpreted.

A novel's override is an optional per-novel field. Version-7 files without it
restore as novels without an override.

## Full device backup

The native full-device archive format is version 2. It is distinct from the
portable backup format and from content-server chapter storage.

Restore validates the archive, database migration history, and expected files
before replacing live state. A version-2 archive from database v20 can restore
to v21 when every transferable schema object and prior migration checksum matches.
The target keeps its own metadata publication receipt. Interrupted restore keeps recovery material rather
than treating a partial replacement as complete.

## Update metadata

Application update metadata uses schema version 1. Unsupported update metadata is
rejected before download/install actions.

Tracing Android APKs use the same application package and signing identity as the
matching release APK so they can replace it without clearing data.

## Content server compatibility

Use current Norea 0.2 app and server builds together.

The app probes server capabilities before using optional protocol features.
Capabilities gate behavior such as:

- chapter-file transfer;
- work metadata and cover synchronization;
- work migration and migration lineage;
- chapter-number reconciliation;
- user-state bulk synchronization and opaque identities;
- full-device backup operations.

A client must not invent fallback semantics for a capability the server does not
advertise. Unsupported optional operations remain unavailable while ordinary
local reading stays usable.

## Content sync state

Content sync cursors, upload fingerprints, deletion exclusions, migration state,
and downloaded-server evidence are durable cache state. They survive restart and
are scoped to the configured server.

The sync engine may perform an explicit reconciliation when a newer client needs
to discover durable local files that predate the local change journal. Once that
checkpoint is recorded, ordinary synchronization returns to incremental discovery.

Local deletion and server deletion are separate. Server deletion records prevent
ordinary rescans from silently republishing removed content. Explicit work
deletion exclusions store the confirmed deletion sequence in
`norea-content-work-deletions:<server>` (reading legacy directory-array entries
with an unknown sequence) and are lifted automatically when the server confirms
an active work revision newer than the recorded deletion, while active migration
holds remain protected. Every device that stores a chapter deleted through the
server API records the deletion when it reaches that device; a later source
download of the chapter or an explicit restore clears it.
Source downloads are journaled under `source-download:` keys in the same local
change journal, which older clients ignore.

## Shared user state

Shared user changes use the migration-11 local journal and the server user-state
delta protocol.

- Local edits are stored durably before upload.
- Sent operation bytes and operation IDs remain stable until acknowledged.
- Server receipts are idempotent.
- Cursors advance only after durable local application/acknowledgement.
- Missing content does not erase shared user-state records.
- Library membership (`kind: "library"`), locally imported works (`pluginId: "local"`),
  and chapter compositions referencing local sources stay strictly device-local;
  they are excluded from outbound sharing and historical remote `library` records
  are ignored during local projection.
- Opaque identities are retained only when the server advertises support.
- Acknowledged `user_state_operation` receipts record `acknowledged_at` and are
  pruned after synchronization once past the client retention window;
  `user_state_progress.acknowledged_sequence` remains authoritative for whether
  an intent was already attempted or acknowledged.
- Workspace `(workspace_id, epoch)` mismatches require explicit user rebind via
  Mode A (`reseed`) or Mode B (`start_fresh`), which persists
  `seed_suppressed = 1` on `user_state_workspace` so pre-epoch local history is
  never re-uploaded.
- When the server advertises `userStateRetentionVersion: 1`, `410 Gone`
  (`cursor-compacted`) triggers full-set `/user-state/snapshot` reconciliation
  (removing absent tombstoned records, cleaning dangling category aliases, and
  preserving pending edits, held migration sources, and pre-`seed_cutoff_at`
  local reading history) without resurrecting deleted items via `seed: true`.

The detailed merge contract is in [user-state.md](user-state.md).

## Work migration and chapter composition

Pending work migrations, migration receipts, chapter-number mappings, and chapter
composition documents are durable state. Restart and retry reuse the recorded
operation identity rather than creating a new semantic operation.

Incoming migration receipts persist compact summary proofs rather than full
chapter mappings or target inventories. When the server advertises
`workMigrationFeedSummaryVersion: 1`, clients paginate with `?view=summary`,
complete absent-source migrations locally in batches, and fetch `?view=replay`
only for migrations whose retired source work exists locally. Oversized legacy
receipts are compacted in place to the summary shape.

Composition and migration state use portable source identities; local row IDs are
never cross-device identities. Source and target must be different remote works:
they may use different plugins or distinct provider-owned work IDs under the
same plugin. Self-migration is rejected before any source work is retired.

Work merges save their storage plan and metadata baseline before moving chapter
folders. The merge transaction also commits the storage journal. On restart,
uncommitted moves return to their source paths; committed moves finish cleanup.
A chapter whose destination folder is absent moves with a single rename; the
transfer records those chapters once in `.norea-transfer-<token>.moves` at the
storage root before the first rename, and recovery restores them from that list.
Unfinished source downloads stay behind as not downloaded and are removed with
the source folder. Unexpected source files or metadata changes stop recovery
without overwriting them. Providers without folder-move support retain the
copy-and-delete path.

## Plugin-owned storage IDs

Source plugins own stable novel IDs used as storage directory names. IDs must be
portable safe child names and must not be silently changed for an existing work.

The host does not derive a replacement ID from the title or source URL when the
plugin-owned ID is missing or invalid.

## Settings and localStorage

Persisted settings use their current documented shapes. New fields should be
additive and default safely when absent.

When a setting migration is required, perform it once and record completion in
the same settings domain. Do not keep permanent compatibility readers for
discarded development-only shapes unless explicitly required.

## Development rules

When changing a persistent format:

1. identify the authoritative current schema;
2. decide whether the change is additive, migrated, or intentionally incompatible;
3. add regression coverage for populated existing data;
4. verify restart/reopen behavior;
5. preserve data on failure;
6. update this document only with the current rule, not an implementation diary.

Historical migration rationale remains available in Git history.
