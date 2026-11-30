//! Undo records for metadata files published before the SQLite commit.
//! All journal operations run under the database's BEGIN IMMEDIATE lock.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

use crate::chapter_media::{
    read_work_metadata_bytes_at, remove_chapter_storage_dir_at_root, remove_work_metadata_file_at,
    restore_work_metadata_bytes_at, undo_rename_chapter_storage_dir_at_root,
};

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum JournalRecord {
    File {
        root: PathBuf,
        relative: String,
        previous: Option<String>,
        intended: Option<String>,
    },
    MoveDir {
        root: PathBuf,
        from: String,
        to: String,
    },
    PruneDir {
        root: PathBuf,
        from: String,
        trash: String,
    },
}

#[derive(Deserialize)]
struct LegacyFileRecord {
    root: PathBuf,
    relative: String,
    previous: Option<String>,
    intended: Option<String>,
}

fn decode_record(header: &[u8]) -> Result<JournalRecord, String> {
    if let Ok(record) = serde_json::from_slice::<JournalRecord>(header) {
        return Ok(record);
    }
    let legacy: LegacyFileRecord =
        serde_json::from_slice(header).map_err(|err| format!("decode metadata undo: {err}"))?;
    Ok(JournalRecord::File {
        root: legacy.root,
        relative: legacy.relative,
        previous: legacy.previous,
        intended: legacy.intended,
    })
}

pub(super) fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Debug)]
pub(super) struct MetadataJournal {
    directory: PathBuf,
    token: Option<String>,
    sequence: usize,
}

impl MetadataJournal {
    pub(super) fn new(database: &Path) -> Self {
        let mut name = database.as_os_str().to_owned();
        name.push(".metadata-undo");
        Self {
            directory: PathBuf::from(name),
            token: None,
            sequence: 0,
        }
    }

    pub(super) fn token(&self) -> Option<&str> {
        self.token.as_deref()
    }

    fn ensure_token(&mut self) -> Result<String, String> {
        if let Some(token) = &self.token {
            return Ok(token.clone());
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|err| format!("metadata undo token: {err}"))?;
        let token = u128::from_be_bytes(random);
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .create(&self.directory)
            .map_err(|err| format!("create metadata undo directory: {err}"))?;
        let formatted = format!("{token:032x}");
        self.token = Some(formatted.clone());
        Ok(formatted)
    }

    fn write_record(&mut self, record: &JournalRecord, payload: &[u8]) -> Result<(), String> {
        let token = self.ensure_token()?;
        let path = self
            .directory
            .join(format!("{token}-{:016x}", self.sequence));
        self.sequence += 1;
        let header =
            serde_json::to_vec(record).map_err(|err| format!("encode metadata undo: {err}"))?;
        let temporary = self.directory.join("pending");
        let mut file =
            fs::File::create(&temporary).map_err(|err| format!("create metadata undo: {err}"))?;
        file.write_all(&header)
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| file.write_all(payload))
            .and_then(|_| file.sync_all())
            .map_err(|err| format!("write metadata undo: {err}"))?;
        drop(file);
        fs::rename(temporary, path).map_err(|err| format!("publish metadata undo: {err}"))
    }

    pub(super) fn next_dir_workspace(
        &mut self,
        base_relative_dir: &str,
        tag: &str,
    ) -> Result<String, String> {
        let token = self.ensure_token()?;
        let seq = self.sequence;
        Ok(format!(
            "{base_relative_dir}.__norea-{tag}-{token}-{seq:016x}"
        ))
    }

    pub(super) fn record(
        &mut self,
        root: &Path,
        relative: &str,
        previous: Option<&[u8]>,
        intended: Option<&[u8]>,
    ) -> Result<(), String> {
        let record = JournalRecord::File {
            root: root.to_owned(),
            relative: relative.to_owned(),
            previous: previous.map(digest),
            intended: intended.map(digest),
        };
        self.write_record(&record, previous.unwrap_or_default())
    }

    pub(super) fn record_dir_move(
        &mut self,
        root: &Path,
        from: &str,
        to: &str,
    ) -> Result<(), String> {
        let record = JournalRecord::MoveDir {
            root: root.to_owned(),
            from: from.to_owned(),
            to: to.to_owned(),
        };
        self.write_record(&record, &[])
    }

    pub(super) fn record_dir_prune(
        &mut self,
        root: &Path,
        from: &str,
        trash: &str,
    ) -> Result<(), String> {
        let record = JournalRecord::PruneDir {
            root: root.to_owned(),
            from: from.to_owned(),
            trash: trash.to_owned(),
        };
        self.write_record(&record, &[])
    }

    pub(super) async fn recover(&self, conn: &mut SqliteConnection) -> Result<(), String> {
        let entries = match fs::read_dir(&self.directory) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(format!("open metadata undo: {err}")),
        };
        let committed: Option<String> =
            sqlx::query_scalar("SELECT token FROM work_metadata_commit WHERE id = 1")
                .fetch_optional(conn)
                .await
                .map_err(|err| format!("read metadata commit: {err}"))?;
        let mut records = entries
            .map(|entry| entry.map(|entry| entry.path()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("list metadata undo: {err}"))?;
        records.sort_unstable();
        for path in records.into_iter().rev() {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("invalid metadata undo filename")?;
            if name != "pending" {
                let (token, sequence) = name
                    .split_once('-')
                    .ok_or("invalid metadata undo filename")?;
                if token.len() != 32
                    || sequence.len() != 16
                    || !token
                        .bytes()
                        .chain(sequence.bytes())
                        .all(|b| b.is_ascii_hexdigit())
                {
                    return Err("invalid metadata undo filename".into());
                }
                if Some(token) == committed.as_deref() {
                    finalize(&path)?;
                } else {
                    restore(&path)?;
                }
            }
            fs::remove_file(&path).map_err(|err| format!("clear metadata undo: {err}"))?;
        }
        fs::remove_dir(&self.directory)
            .map_err(|err| format!("clear metadata undo directory: {err}"))
    }
}

fn finalize(path: &Path) -> Result<(), String> {
    let data = fs::read(path).map_err(|err| format!("read metadata undo: {err}"))?;
    let split = data
        .iter()
        .position(|&b| b == b'\n')
        .ok_or("incomplete metadata undo header")?;
    match decode_record(&data[..split])? {
        JournalRecord::File { .. } | JournalRecord::MoveDir { .. } => Ok(()),
        JournalRecord::PruneDir { root, trash, .. } => {
            remove_chapter_storage_dir_at_root(&root, &trash)
        }
    }
}

fn restore(path: &Path) -> Result<(), String> {
    let data = fs::read(path).map_err(|err| format!("read metadata undo: {err}"))?;
    let split = data
        .iter()
        .position(|&b| b == b'\n')
        .ok_or("incomplete metadata undo header")?;
    let record = decode_record(&data[..split])?;
    let previous = &data[split + 1..];
    match record {
        JournalRecord::File {
            root,
            relative,
            previous: previous_hash,
            intended,
        } => {
            if previous_hash
                .as_ref()
                .is_some_and(|hash| *hash != digest(previous))
                || (previous_hash.is_none() && !previous.is_empty())
            {
                return Err("metadata undo checksum mismatch".into());
            }
            if !root.is_dir() {
                return Err(format!(
                    "metadata undo needs storage folder '{}'",
                    root.display()
                ));
            }
            let current = read_work_metadata_bytes_at(&root, &relative)?;
            let current_hash = current.as_deref().map(digest);
            if current_hash == previous_hash {
                // Reads can return the .bak file between the two publication renames.
                if root.join(&relative).is_file() {
                    return Ok(());
                }
            } else if current_hash != intended {
                return Err(format!(
                    "work metadata: '{}' changed outside the transaction. Existing files and the recovery backup were retained.",
                    relative
                ));
            }
            match previous_hash {
                Some(_) => restore_work_metadata_bytes_at(&root, &relative, previous),
                None => remove_work_metadata_file_at(&root, &relative),
            }
        }
        JournalRecord::MoveDir { root, from, to } => {
            if !previous.is_empty() {
                return Err("metadata undo checksum mismatch".into());
            }
            undo_rename_chapter_storage_dir_at_root(&root, &from, &to)
        }
        JournalRecord::PruneDir { root, from, trash } => {
            if !previous.is_empty() {
                return Err("metadata undo checksum mismatch".into());
            }
            undo_rename_chapter_storage_dir_at_root(&root, &from, &trash)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chapter_media::write_work_metadata_bytes_at;
    use crate::database::open_and_migrate_pools;
    use crate::db::tx::{with_write_tx, TxOptions};
    use std::process::Command;

    const NOVEL: &str = "contents/demo/work/novel.json";
    const COVER: &str = "contents/demo/work/cover.png";
    const OVERRIDE: &str = "contents/demo/work/override.json";

    #[tokio::test]
    async fn interrupted_publication_recovers_on_open() {
        const CHILD_ROOT: &str = "NOREA_TEST_METADATA_CRASH_ROOT";
        if let Some(root) = std::env::var_os(CHILD_ROOT) {
            let root = PathBuf::from(root);
            let db = open_and_migrate_pools(&root.join("norea.db"))
                .await
                .unwrap();
            with_write_tx::<(), _>(db.writer(), TxOptions::default(), move |conn, ctx| {
                Box::pin(async move {
                    sqlx::query(
                        "INSERT INTO novel(plugin_id,path,name) VALUES('demo','/work','New')",
                    )
                    .execute(conn)
                    .await
                    .map_err(|err| err.to_string())?;
                    ctx.write_metadata_file(&root, NOVEL, b"1")?;
                    ctx.write_metadata_file(&root, NOVEL, b"2")?;
                    ctx.remove_metadata_file(&root, COVER)?;
                    ctx.write_metadata_file(&root, OVERRIDE, b"{}")?;
                    std::process::exit(86)
                })
            })
            .await
            .unwrap();
            unreachable!();
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let database = root.join("norea.db");
        fs::create_dir_all(root.join("contents/demo/work")).unwrap();
        fs::write(root.join(NOVEL), b"prior malformed JSON").unwrap();
        fs::write(root.join(COVER), b"cover").unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "db::tx::metadata_journal::tests::interrupted_publication_recovers_on_open",
            ])
            .env(CHILD_ROOT, root)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(86));
        assert_eq!(fs::read(root.join(NOVEL)).unwrap(), b"2");
        assert!(!root.join(COVER).exists());
        assert!(root.join(OVERRIDE).exists());

        fs::write(root.join(NOVEL), b"3").unwrap();
        assert!(open_and_migrate_pools(&database)
            .await
            .err()
            .unwrap()
            .contains("changed outside"));
        assert_eq!(fs::read(root.join(NOVEL)).unwrap(), b"3");
        fs::write(root.join(NOVEL), b"2").unwrap();
        let db = open_and_migrate_pools(&database).await.unwrap();
        assert_eq!(fs::read(root.join(NOVEL)).unwrap(), b"prior malformed JSON");
        assert_eq!(fs::read(root.join(COVER)).unwrap(), b"cover");
        assert!(!root.join(OVERRIDE).exists());
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM novel")
            .fetch_one(db.reader())
            .await
            .unwrap();
        assert_eq!(rows, 0);
        db.close().await;
        open_and_migrate_pools(&database)
            .await
            .unwrap()
            .close()
            .await;
    }

    #[tokio::test]
    async fn interrupted_rename_restores_the_discoverable_filename() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let database = root.join("norea.db");
        let db = open_and_migrate_pools(&database).await.unwrap();
        let mut journal = MetadataJournal::new(&database);
        let tx = db.writer().begin_with("BEGIN IMMEDIATE").await.unwrap();

        write_work_metadata_bytes_at(root, NOVEL, b"1").unwrap();
        journal.record(root, NOVEL, Some(b"1"), Some(b"2")).unwrap();
        let path = root.join(NOVEL);
        let backup = path.with_extension("json.bak");
        let pending = path.with_extension("json.tmp");
        fs::write(&pending, b"2").unwrap();
        fs::rename(&path, &backup).unwrap();
        tx.rollback().await.unwrap();
        db.close().await;

        open_and_migrate_pools(&database)
            .await
            .unwrap()
            .close()
            .await;
        assert_eq!(fs::read(&path).unwrap(), b"1");
        assert!(!backup.exists());
        assert!(!pending.exists());
    }

    #[tokio::test]
    async fn committed_publication_survives_interrupted_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let database = root.join("norea.db");
        let db = open_and_migrate_pools(&database).await.unwrap();
        let mut journal = MetadataJournal::new(&database);
        let mut tx = db.writer().begin_with("BEGIN IMMEDIATE").await.unwrap();
        journal.record(root, NOVEL, None, Some(b"1")).unwrap();
        write_work_metadata_bytes_at(root, NOVEL, b"1").unwrap();
        sqlx::query("INSERT INTO work_metadata_commit VALUES(1, ?1)")
            .bind(journal.token().unwrap())
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        db.close().await;
        open_and_migrate_pools(&database)
            .await
            .unwrap()
            .close()
            .await;
        assert_eq!(fs::read(root.join(NOVEL)).unwrap(), b"1");
        assert!(!journal.directory.exists());
    }

    #[tokio::test]
    async fn interrupted_directory_relocation_and_prune_recovers_on_open() {
        const CHILD_ROOT: &str = "NOREA_TEST_DIR_RELOCATE_CRASH_ROOT";
        if let Some(root) = std::env::var_os(CHILD_ROOT) {
            let root = PathBuf::from(root);
            let db = open_and_migrate_pools(&root.join("norea.db"))
                .await
                .unwrap();
            with_write_tx::<(), _>(db.writer(), TxOptions::default(), move |conn, ctx| {
                Box::pin(async move {
                    sqlx::query(
                        "INSERT INTO novel(id, plugin_id, source_novel_id, path, name, is_local, in_library) \
                         VALUES(1, 'local', 'local', 'local', 'Local', 1, 1)",
                    )
                    .execute(conn)
                    .await
                    .map_err(|err| err.to_string())?;
                    let temp1 = ctx.allocate_chapter_dir_temp("contents/local/local/1")?;
                    let temp2 = ctx.allocate_chapter_dir_temp("contents/local/local/2")?;
                    ctx.move_chapter_dir(&root, "contents/local/local/1", &temp1)?;
                    ctx.move_chapter_dir(&root, "contents/local/local/2", &temp2)?;
                    ctx.move_chapter_dir(&root, &temp1, "contents/local/local/2")?;
                    ctx.move_chapter_dir(&root, &temp2, "contents/local/local/1")?;
                    ctx.prune_chapter_dir(&root, "contents/local/local/99")?;
                    std::process::exit(87)
                })
            })
            .await
            .unwrap();
            unreachable!();
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let database = root.join("norea.db");
        fs::create_dir_all(root.join("contents/local/local/1")).unwrap();
        fs::create_dir_all(root.join("contents/local/local/2")).unwrap();
        fs::create_dir_all(root.join("contents/local/local/99")).unwrap();
        fs::write(root.join("contents/local/local/1/content.html"), b"first").unwrap();
        fs::write(root.join("contents/local/local/2/content.html"), b"second").unwrap();
        fs::write(root.join("contents/local/local/99/content.html"), b"stale").unwrap();

        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "db::tx::metadata_journal::tests::interrupted_directory_relocation_and_prune_recovers_on_open",
            ])
            .env(CHILD_ROOT, root)
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(87));
        assert_eq!(
            fs::read(root.join("contents/local/local/1/content.html")).unwrap(),
            b"second"
        );
        assert_eq!(
            fs::read(root.join("contents/local/local/2/content.html")).unwrap(),
            b"first"
        );
        assert!(!root.join("contents/local/local/99").exists());

        let db = open_and_migrate_pools(&database).await.unwrap();
        assert_eq!(
            fs::read(root.join("contents/local/local/1/content.html")).unwrap(),
            b"first"
        );
        assert_eq!(
            fs::read(root.join("contents/local/local/2/content.html")).unwrap(),
            b"second"
        );
        assert_eq!(
            fs::read(root.join("contents/local/local/99/content.html")).unwrap(),
            b"stale"
        );
        let children: Vec<String> = fs::read_dir(root.join("contents/local/local"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(!children.iter().any(|name| name.contains(".__norea-")));
        db.close().await;
    }

    #[tokio::test]
    async fn committed_directory_prune_deletes_trash_on_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let database = root.join("norea.db");
        let db = open_and_migrate_pools(&database).await.unwrap();
        fs::create_dir_all(root.join("contents/local/local/1")).unwrap();
        fs::create_dir_all(root.join("contents/local/local/stale")).unwrap();
        fs::write(root.join("contents/local/local/1/content.html"), b"kept").unwrap();
        fs::write(
            root.join("contents/local/local/stale/content.html"),
            b"gone",
        )
        .unwrap();

        let root_for_tx = root.clone();
        with_write_tx(db.writer(), TxOptions::default(), move |_conn, ctx| {
            Box::pin(async move {
                ctx.prune_chapter_dir(&root_for_tx, "contents/local/local/stale")?;
                Ok(())
            })
        })
        .await
        .unwrap();

        assert!(root.join("contents/local/local/1/content.html").is_file());
        assert!(!root.join("contents/local/local/stale").exists());
        let children: Vec<String> = fs::read_dir(root.join("contents/local/local"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(children, vec!["1"]);
        db.close().await;
    }
}
