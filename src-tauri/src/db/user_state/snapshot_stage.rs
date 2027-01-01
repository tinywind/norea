use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

use super::ledger::stored_record_row_from_dto;
use super::types::{random_uuid_v4, UserStateBindingDto, UserStateRecordDto};

const SNAPSHOT_STAGE_DIR_NAME: &str = "user-state-snapshot-stage";
const MAX_ACTIVE_SNAPSHOT_STAGES: usize = 8;

struct StagedSnapshotSession {
    binding: UserStateBindingDto,
    file_path: Option<PathBuf>,
    writer: Option<BufWriter<File>>,
    record_count: u64,
}

impl Drop for StagedSnapshotSession {
    fn drop(&mut self) {
        self.writer.take();
        if let Some(path) = self.file_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub struct StagedSnapshotFileGuard {
    path: PathBuf,
}

impl StagedSnapshotFileGuard {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagedSnapshotFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

#[derive(Default)]
pub struct UserStateSnapshotStageState {
    sessions: Mutex<HashMap<String, StagedSnapshotSession>>,
}

pub fn snapshot_stage_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("db user state: resolve snapshot stage directory: {err}"))?
        .join(SNAPSHOT_STAGE_DIR_NAME);
    fs::create_dir_all(&dir)
        .map_err(|err| format!("db user state: create snapshot stage directory: {err}"))?;
    Ok(dir)
}

pub fn cleanup_snapshot_stages_startup(app: &AppHandle) -> Result<(), String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|err| format!("db user state: resolve snapshot stage directory: {err}"))?
        .join(SNAPSHOT_STAGE_DIR_NAME);
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(format!(
                "db user state: read snapshot stage directory: {err}"
            ))
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

impl UserStateSnapshotStageState {
    pub fn begin(&self, dir: &Path, binding: UserStateBindingDto) -> Result<String, String> {
        fs::create_dir_all(dir)
            .map_err(|err| format!("db user state: create snapshot stage directory: {err}"))?;
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "db user state: snapshot stage lock poisoned".to_string())?;
        if sessions.len() >= MAX_ACTIVE_SNAPSHOT_STAGES {
            return Err("db user state: too many active snapshot staging sessions".to_string());
        }
        for _ in 0..16 {
            let stage_id = random_uuid_v4()?;
            if sessions.contains_key(&stage_id) {
                continue;
            }
            let file_path = dir.join(format!("{stage_id}.ndjson"));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let file = match options.open(&file_path) {
                Ok(file) => file,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(format!(
                        "db user state: create snapshot stage file: {err}"
                    ));
                }
            };
            sessions.insert(
                stage_id.clone(),
                StagedSnapshotSession {
                    binding,
                    file_path: Some(file_path),
                    writer: Some(BufWriter::with_capacity(64 * 1024, file)),
                    record_count: 0,
                },
            );
            return Ok(stage_id);
        }
        Err("db user state: failed to allocate unique snapshot stage ID".to_string())
    }

    pub fn append(
        &self,
        stage_id: &str,
        binding: &UserStateBindingDto,
        records: &[UserStateRecordDto],
    ) -> Result<u64, String> {
        let mut encoded_lines = Vec::with_capacity(records.len());
        for record in records {
            let row = stored_record_row_from_dto(record)?;
            let line = serde_json::to_string(&row)
                .map_err(|err| format!("db user state: encode staged snapshot record: {err}"))?;
            encoded_lines.push(line);
        }

        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "db user state: snapshot stage lock poisoned".to_string())?;
        let session = sessions
            .get_mut(stage_id)
            .ok_or_else(|| "db user state: snapshot staging session not found".to_string())?;
        if session.binding != *binding {
            return Err(
                "db user state: snapshot staging session binding does not match".to_string(),
            );
        }
        let writer = session
            .writer
            .as_mut()
            .ok_or_else(|| "db user state: snapshot staging session is already closed".to_string())?;
        for line in &encoded_lines {
            writer
                .write_all(line.as_bytes())
                .and_then(|()| writer.write_all(b"\n"))
                .map_err(|err| format!("db user state: write staged snapshot record: {err}"))?;
        }
        writer
            .flush()
            .map_err(|err| format!("db user state: flush staged snapshot file: {err}"))?;
        session.record_count = session
            .record_count
            .saturating_add(encoded_lines.len() as u64);
        Ok(session.record_count)
    }

    pub fn take(
        &self,
        stage_id: &str,
        binding: &UserStateBindingDto,
    ) -> Result<StagedSnapshotFileGuard, String> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "db user state: snapshot stage lock poisoned".to_string())?;
        let matches = sessions
            .get(stage_id)
            .ok_or_else(|| "db user state: snapshot staging session not found".to_string())?
            .binding
            == *binding;
        if !matches {
            return Err(
                "db user state: snapshot staging session binding does not match".to_string(),
            );
        }
        let mut session = sessions
            .remove(stage_id)
            .ok_or_else(|| "db user state: snapshot staging session not found".to_string())?;
        if let Some(mut writer) = session.writer.take() {
            writer
                .flush()
                .map_err(|err| format!("db user state: flush staged snapshot file: {err}"))?;
        }
        let path = session
            .file_path
            .take()
            .ok_or_else(|| "db user state: snapshot stage file path missing".to_string())?;
        Ok(StagedSnapshotFileGuard { path })
    }

    pub fn abort(&self, stage_id: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(stage_id);
        }
    }
}
