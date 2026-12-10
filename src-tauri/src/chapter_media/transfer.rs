//! Chapter storage transfers and explicit directory operations.

use super::chapter_media_blocking;
use super::media::{copy_file_without_copy_file_range, regular_file_len};
use super::paths::{
    ensure_contents_nomedia, media_root, relative_storage_path, CONTENTS_ROOT_DIR,
    MEDIA_ARCHIVE_FILE, MEDIA_DOWNLOAD_DIR,
};
use super::types::{
    ChapterStorageTransferEntry, ChapterStorageTransferOutcome, ChapterStorageTransferPreparation,
    ChapterStorageTransferPreparedEntry,
};
use std::{
    collections::HashSet,
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::AppHandle;

fn safe_content_storage_relative_dir(
    value: &str,
    allowed_depths: &[usize],
) -> Result<PathBuf, String> {
    if value.is_empty() || value.contains('\0') {
        return Err("chapter media: chapter storage path is invalid".to_string());
    }
    let path = PathBuf::from(value);
    if path.is_absolute() {
        return Err("chapter media: chapter storage path must be relative".to_string());
    }
    let mut segments = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(segment) => segments.push(segment.to_os_string()),
            _ => return Err("chapter media: chapter storage path is invalid".to_string()),
        }
    }
    if !allowed_depths.contains(&segments.len())
        || segments.first().map(|segment| segment.as_os_str())
            != Some(std::ffi::OsStr::new(CONTENTS_ROOT_DIR))
    {
        return Err(
            "chapter media: chapter storage path must stay within a novel or chapter directory"
                .to_string(),
        );
    }
    Ok(segments.into_iter().collect())
}

fn safe_chapter_storage_relative_dir(value: &str) -> Result<PathBuf, String> {
    safe_content_storage_relative_dir(value, &[4])
}

fn safe_chapter_storage_removal_relative_dir(value: &str) -> Result<PathBuf, String> {
    safe_content_storage_relative_dir(value, &[3, 4])
}

fn storage_metadata(path: &Path, context: &str) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(format!("{context}: symbolic links are not allowed"))
        }
        Ok(metadata) => Ok(Some(metadata)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("{context}: {err}")),
    }
}

fn validate_storage_path_ancestors(root: &Path, relative: &Path) -> Result<(), String> {
    let root_metadata = fs::symlink_metadata(root)
        .map_err(|err| format!("chapter media: inspect storage root: {err}"))?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(
            "chapter media: storage root must be a directory without symbolic links".to_string(),
        );
    }
    let canonical_root = root
        .canonicalize()
        .map_err(|err| format!("chapter media: canonicalize storage root: {err}"))?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return Err("chapter media: chapter storage path is invalid".to_string());
        };
        current.push(segment);
        let Some(metadata) = storage_metadata(&current, "chapter media: inspect storage path")?
        else {
            break;
        };
        if metadata.is_dir() {
            let canonical = current
                .canonicalize()
                .map_err(|err| format!("chapter media: canonicalize storage path: {err}"))?;
            if !canonical.starts_with(&canonical_root) {
                return Err(
                    "chapter media: chapter storage path escaped the storage root".to_string(),
                );
            }
        }
    }
    Ok(())
}

fn validate_storage_tree_without_symlinks(path: &Path) -> Result<(), String> {
    let Some(metadata) = storage_metadata(path, "chapter media: inspect storage tree")? else {
        return Ok(());
    };
    if metadata.is_file() {
        return Ok(());
    }
    if !metadata.is_dir() {
        return Err("chapter media: storage tree contains an unsupported entry".to_string());
    }
    for entry in
        fs::read_dir(path).map_err(|err| format!("chapter media: read storage tree: {err}"))?
    {
        let entry = entry.map_err(|err| format!("chapter media: read storage entry: {err}"))?;
        validate_storage_tree_without_symlinks(&entry.path())?;
    }
    Ok(())
}

fn remove_transfer_path(path: &Path, context: &str) -> Result<(), String> {
    let Some(metadata) = storage_metadata(path, context)? else {
        return Ok(());
    };
    let removed = if metadata.is_dir() {
        validate_storage_tree_without_symlinks(path)?;
        fs::remove_dir_all(path)
    } else if metadata.is_file() {
        fs::remove_file(path)
    } else {
        return Err(format!("{context}: unsupported storage entry"));
    };
    match removed {
        Err(err) if err.kind() != ErrorKind::NotFound => Err(format!("{context}: {err}")),
        _ => Ok(()),
    }
}

fn copy_storage_tree(source: &Path, target: &Path) -> Result<(), String> {
    let metadata = storage_metadata(source, "chapter media: inspect transfer source")?
        .ok_or_else(|| "chapter media: transfer source disappeared".to_string())?;
    if metadata.is_file() {
        copy_file_without_copy_file_range(source, target)
            .map(|_| ())
            .map_err(|err| format!("chapter media: copy transfer file: {err}"))?;
        return Ok(());
    }
    if !metadata.is_dir() {
        return Err("chapter media: transfer source contains an unsupported entry".to_string());
    }
    fs::create_dir(target)
        .map_err(|err| format!("chapter media: create transfer directory: {err}"))?;
    for entry in
        fs::read_dir(source).map_err(|err| format!("chapter media: read transfer source: {err}"))?
    {
        let entry = entry.map_err(|err| format!("chapter media: read transfer entry: {err}"))?;
        copy_storage_tree(&entry.path(), &target.join(entry.file_name()))?;
    }
    Ok(())
}

#[derive(Debug)]
struct ChapterStorageTransferArtifacts {
    content_path: PathBuf,
    content_bytes: u64,
    media_bytes: u64,
}

fn storage_tree_file_bytes(path: &Path) -> Result<u64, String> {
    let Some(metadata) = storage_metadata(path, "chapter media: inspect transfer media")? else {
        return Ok(0);
    };
    if metadata.is_file() {
        return regular_file_len(path, &metadata, "chapter media: read transfer media size");
    }
    if !metadata.is_dir() {
        return Err("chapter media: transfer media contains an unsupported entry".to_string());
    }
    let mut bytes = 0_u64;
    for entry in
        fs::read_dir(path).map_err(|err| format!("chapter media: read transfer media: {err}"))?
    {
        let entry =
            entry.map_err(|err| format!("chapter media: read transfer media entry: {err}"))?;
        bytes = bytes
            .checked_add(storage_tree_file_bytes(&entry.path())?)
            .ok_or_else(|| "chapter media: transfer media byte count overflowed".to_string())?;
    }
    Ok(bytes)
}

fn inspect_transfer_artifacts(
    chapter_dir: &Path,
) -> Result<Option<ChapterStorageTransferArtifacts>, String> {
    let Some(directory_metadata) =
        storage_metadata(chapter_dir, "chapter media: inspect transfer chapter")?
    else {
        return Ok(None);
    };
    if !directory_metadata.is_dir() {
        return Ok(None);
    }
    for file_name in ["content.html", "content.pdf"] {
        let content_path = chapter_dir.join(file_name);
        let Some(content_metadata) =
            storage_metadata(&content_path, "chapter media: inspect transfer content")?
        else {
            continue;
        };
        if !content_metadata.is_file() {
            return Err("chapter media: transfer content path is not a file".to_string());
        }
        let media_bytes = storage_tree_file_bytes(&chapter_dir.join(MEDIA_DOWNLOAD_DIR))?
            .checked_add(storage_tree_file_bytes(
                &chapter_dir.join(MEDIA_ARCHIVE_FILE),
            )?)
            .ok_or_else(|| "chapter media: transfer media byte count overflowed".to_string())?;
        return Ok(Some(ChapterStorageTransferArtifacts {
            content_path,
            content_bytes: content_metadata.len(),
            media_bytes,
        }));
    }
    Ok(None)
}

fn validate_transfer_token(token: &str) -> Result<(), String> {
    if token.is_empty()
        || token.len() > 128
        || !token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("chapter media: invalid chapter storage transfer token".to_string());
    }
    Ok(())
}

fn chapter_storage_transfer_token() -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("{timestamp}-{}", std::process::id())
}

fn transfer_sibling_path(target: &Path, token: &str, kind: &str) -> Result<PathBuf, String> {
    validate_transfer_token(token)?;
    let parent = target
        .parent()
        .ok_or_else(|| "chapter media: transfer target has no parent".to_string())?;
    let name = target
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "chapter media: transfer target name is invalid".to_string())?;
    Ok(parent.join(format!(".{name}.norea-transfer-{token}.{kind}")))
}

fn transfer_marker_path(target: &Path, token: &str) -> Result<PathBuf, String> {
    validate_transfer_token(token)?;
    Ok(target.join(format!(".norea-transfer-{token}")))
}

fn has_transfer_marker(target: &Path, token: &str) -> Result<bool, String> {
    let marker = transfer_marker_path(target, token)?;
    match storage_metadata(&marker, "chapter media: inspect transfer marker")? {
        Some(metadata) if metadata.is_file() => Ok(true),
        Some(_) => Err("chapter media: transfer marker is not a file".to_string()),
        None => Ok(false),
    }
}

const MOVE_MARKER: &[u8] = b"{\"mode\":\"move\"}";

/// Entries a move renames straight into an absent target, recorded once before the first rename.
/// A direct move leaves no marker in the chapter, so recovery restores those entries from this list.
fn direct_move_ledger_path(root: &Path, token: &str) -> Result<PathBuf, String> {
    validate_transfer_token(token)?;
    Ok(root.join(format!(".norea-transfer-{token}.moves")))
}

fn write_direct_move_ledger(root: &Path, token: &str, entry_ids: &[String]) -> Result<(), String> {
    let body = serde_json::to_vec(entry_ids)
        .map_err(|err| format!("chapter media: encode direct move ledger: {err}"))?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(direct_move_ledger_path(root, token)?)
        .map_err(|err| format!("chapter media: create direct move ledger: {err}"))?;
    std::io::Write::write_all(&mut file, &body)
        .and_then(|()| file.sync_all())
        .map_err(|err| format!("chapter media: write direct move ledger: {err}"))
}

fn read_direct_move_ledger(root: &Path, token: &str) -> Result<HashSet<String>, String> {
    let path = direct_move_ledger_path(root, token)?;
    if storage_metadata(&path, "chapter media: inspect direct move ledger")?.is_none() {
        return Ok(HashSet::new());
    }
    let body = fs::read(&path).map_err(|err| format!("chapter media: read direct move ledger: {err}"))?;
    // A ledger cut short before its first rename has nothing to restore.
    Ok(serde_json::from_slice::<Vec<String>>(&body).map(|ids| ids.into_iter().collect()).unwrap_or_default())
}

/// Moves a directly moved chapter back. Its target was absent when the move started, so a target
/// present without its source can only be the moved chapter.
fn restore_direct_move(root: &Path, entry: &ChapterStorageTransferEntry) -> Result<(), String> {
    let source = root.join(safe_chapter_storage_relative_dir(&entry.source_relative_dir)?);
    let target = root.join(safe_chapter_storage_relative_dir(&entry.target_relative_dir)?);
    if storage_metadata(&target, "chapter media: inspect direct move target")?.is_none() {
        return Ok(());
    }
    if storage_metadata(&source, "chapter media: inspect direct move source")?.is_some() {
        return Err("chapter media: cannot restore a moved chapter over an occupied source".into());
    }
    fs::rename(&target, &source).map_err(|error| format!("chapter media: restore moved chapter: {error}"))
}

fn restore_transfer_candidate(source: &Path, candidate: &Path, token: &str) -> Result<(), String> {
    if !has_transfer_marker(candidate, token)? {
        return Ok(());
    }
    let marker = transfer_marker_path(candidate, token)?;
    if candidate == source {
        if fs::read(&marker).map_err(|error| format!("chapter media: read transfer marker: {error}"))? == MOVE_MARKER {
            return remove_transfer_path(&marker, "chapter media: remove source move marker");
        }
        return Ok(());
    }
    if fs::read(&marker).map_err(|error| format!("chapter media: read transfer marker: {error}"))? == MOVE_MARKER {
        if candidate != source {
            if storage_metadata(source, "chapter media: inspect move rollback source")?.is_some() {
                return Err("chapter media: cannot restore a moved chapter over an occupied source".into());
            }
            fs::rename(candidate, source).map_err(|error| format!("chapter media: restore moved chapter: {error}"))?;
        }
        remove_transfer_path(&transfer_marker_path(source, token)?, "chapter media: remove restored move marker")
    } else {
        remove_transfer_path(candidate, "chapter media: remove rolled back transfer copy")
    }
}

fn rollback_transfer_entry(root: &Path, entry: &ChapterStorageTransferEntry, token: &str) -> Result<(), String> {
    let source_relative = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
    let target_relative = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
    validate_storage_path_ancestors(root, &source_relative)?;
    validate_storage_path_ancestors(root, &target_relative)?;
    let source = root.join(source_relative);
    let target = root.join(target_relative);
    let stage = transfer_sibling_path(&target, token, "stage")?;
    let backup = transfer_sibling_path(&target, token, "backup")?;
    restore_transfer_candidate(&source, &target, token)?;
    restore_transfer_candidate(&source, &stage, token)?;
    remove_transfer_path(&stage, "chapter media: remove rolled back transfer stage")?;
    if storage_metadata(&backup, "chapter media: inspect transfer backup")?.is_some() {
        if storage_metadata(&target, "chapter media: inspect rollback target")?.is_some() {
            return Err("chapter media: cannot restore transfer backup over an unmarked target".into());
        }
        fs::rename(&backup, &target).map_err(|error| format!("chapter media: restore transfer target: {error}"))?;
    }
    if has_transfer_marker(&source, token)? {
        restore_transfer_candidate(&source, &source, token)?;
    }
    Ok(())
}

fn transfer_prepared_entry(
    root: &Path,
    entry: ChapterStorageTransferEntry,
    outcome: ChapterStorageTransferOutcome,
    replaced_target: bool,
    artifacts: Option<ChapterStorageTransferArtifacts>,
) -> Result<ChapterStorageTransferPreparedEntry, String> {
    let (content_file, content_bytes, media_bytes) = if let Some(artifacts) = artifacts {
        (
            Some(relative_storage_path(root, &artifacts.content_path)?),
            artifacts.content_bytes,
            artifacts.media_bytes,
        )
    } else {
        (None, 0, 0)
    };
    Ok(ChapterStorageTransferPreparedEntry {
        entry_id: entry.entry_id,
        source_relative_dir: entry.source_relative_dir,
        target_relative_dir: entry.target_relative_dir,
        outcome,
        replaced_target,
        content_file,
        content_bytes,
        media_bytes,
    })
}

fn prepare_chapter_storage_transfer_entry_at_root(
    root: &Path,
    entry: ChapterStorageTransferEntry,
    token: &str,
    require_empty_targets: bool,
    move_source: bool,
    direct_move: bool,
) -> Result<ChapterStorageTransferPreparedEntry, String> {
    let source_relative = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
    let target_relative = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
    validate_storage_path_ancestors(root, &source_relative)?;
    validate_storage_path_ancestors(root, &target_relative)?;
    let source = root.join(&source_relative);
    let target = root.join(&target_relative);

    let target_exists = storage_metadata(&target, "chapter media: inspect transfer target")?.is_some();
    if target_exists {
        if require_empty_targets {
            return Err("chapter media: transfer target must be absent".to_string());
        }
        validate_storage_tree_without_symlinks(&target)?;
    }
    if let Some(artifacts) = inspect_transfer_artifacts(&target)? {
        return transfer_prepared_entry(
            root,
            entry,
            ChapterStorageTransferOutcome::KeptTarget,
            false,
            Some(artifacts),
        );
    }

    let Some(source_metadata) =
        storage_metadata(&source, "chapter media: inspect transfer source")?
    else {
        return transfer_prepared_entry(
            root,
            entry,
            ChapterStorageTransferOutcome::SourceNotDownloaded,
            false,
            None,
        );
    };
    if !source_metadata.is_dir() {
        return Err("chapter media: transfer source is not a directory".to_string());
    }
    let Some(source_artifacts) = inspect_transfer_artifacts(&source)? else {
        if require_empty_targets {
            return Err("chapter media: transfer source has unfinished content".to_string());
        }
        return transfer_prepared_entry(
            root,
            entry,
            ChapterStorageTransferOutcome::SourceNotDownloaded,
            false,
            None,
        );
    };

    let target_parent = target
        .parent()
        .ok_or_else(|| "chapter media: transfer target has no parent".to_string())?;
    fs::create_dir_all(target_parent)
        .map_err(|err| format!("chapter media: create transfer target parent: {err}"))?;
    validate_storage_path_ancestors(root, &target_relative)?;
    // One rename on shared storage instead of a marker, a stage and a second rename.
    if direct_move && !target_exists {
        match fs::rename(&source, &target) {
            Ok(()) => {
                let content_path = target.join(
                    source_artifacts
                        .content_path
                        .strip_prefix(&source)
                        .map_err(|_| "chapter media: transfer content is outside its chapter".to_string())?,
                );
                return transfer_prepared_entry(
                    root,
                    entry,
                    ChapterStorageTransferOutcome::MovedSource,
                    false,
                    Some(ChapterStorageTransferArtifacts { content_path, ..source_artifacts }),
                );
            }
            Err(error) if error.kind() == ErrorKind::CrossesDevices => {}
            Err(error) => return Err(format!("chapter media: move transfer directory: {error}")),
        }
    }
    let stage = transfer_sibling_path(&target, token, "stage")?;
    let backup = transfer_sibling_path(&target, token, "backup")?;
    if storage_metadata(&stage, "chapter media: inspect transfer stage")?.is_some()
        || storage_metadata(&backup, "chapter media: inspect transfer backup")?.is_some()
    {
        return Err("chapter media: chapter storage transfer workspace already exists".to_string());
    }

    let mut replaced_target = false;
    let mut moved_source = false;
    let result = (|| -> Result<ChapterStorageTransferPreparedEntry, String> {
        if move_source {
            validate_storage_tree_without_symlinks(&source)?;
            let source_marker = transfer_marker_path(&source, token)?;
            fs::OpenOptions::new().write(true).create_new(true).open(&source_marker)
                .and_then(|mut file| std::io::Write::write_all(&mut file, MOVE_MARKER))
                .map_err(|error| format!("chapter media: write source move marker: {error}"))?;
            match fs::rename(&source, &stage) {
                Ok(()) => moved_source = true,
                Err(error) => {
                    remove_transfer_path(&source_marker, "chapter media: remove unsupported move marker")?;
                    if error.kind() != ErrorKind::CrossesDevices {
                        return Err(format!("chapter media: move transfer directory: {error}"));
                    }
                }
            }
        }
        if !moved_source { copy_storage_tree(&source, &stage)?; }
        let marker = transfer_marker_path(&stage, token)?;
        if !moved_source && storage_metadata(&marker, "chapter media: inspect transfer marker")?.is_some() {
            return Err(
                "chapter media: transfer marker already exists in copied source".to_string(),
            );
        }
        if !moved_source {
            fs::write(&marker, token)
                .map_err(|err| format!("chapter media: write transfer marker: {err}"))?;
        }
        let staged_artifacts = inspect_transfer_artifacts(&stage)?.ok_or_else(|| {
            "chapter media: copied transfer stage has no final content".to_string()
        })?;
        if staged_artifacts.content_bytes != source_artifacts.content_bytes
            || staged_artifacts.media_bytes != source_artifacts.media_bytes
        {
            return Err(
                "chapter media: copied transfer stage failed artifact verification".to_string(),
            );
        }

        if require_empty_targets
            && storage_metadata(&target, "chapter media: inspect transfer target")?.is_some()
        {
            return Err("chapter media: transfer target appeared during preparation".to_string());
        }
        if let Some(target_artifacts) = inspect_transfer_artifacts(&target)? {
            if moved_source { restore_transfer_candidate(&source, &stage, token)?; }
            remove_transfer_path(&stage, "chapter media: remove superseded transfer stage")?;
            return transfer_prepared_entry(
                root,
                entry.clone(),
                ChapterStorageTransferOutcome::KeptTarget,
                false,
                Some(target_artifacts),
            );
        }

        replaced_target =
            storage_metadata(&target, "chapter media: inspect transfer target")?.is_some();
        if require_empty_targets && replaced_target {
            return Err("chapter media: transfer target appeared during preparation".to_string());
        }
        if replaced_target {
            fs::rename(&target, &backup)
                .map_err(|err| format!("chapter media: backup invalid transfer target: {err}"))?;
        }
        fs::rename(&stage, &target)
            .map_err(|err| format!("chapter media: publish chapter storage transfer: {err}"))?;
        let target_artifacts = inspect_transfer_artifacts(&target)?.ok_or_else(|| {
            "chapter media: published transfer target has no final content".to_string()
        })?;
        transfer_prepared_entry(
            root,
            entry.clone(),
            if moved_source { ChapterStorageTransferOutcome::MovedSource } else { ChapterStorageTransferOutcome::CopiedSource },
            replaced_target,
            Some(target_artifacts),
        )
    })();
    match result {
        Ok(prepared) => Ok(prepared),
        Err(error) => {
            match rollback_transfer_entry(root, &entry, token) {
                Ok(()) => Err(error),
                Err(recovery_error) => Err(format!("{error}; chapter storage transfer entry recovery failed: {recovery_error}")),
            }
        }
    }
}

fn validate_transfer_entries(entries: &[ChapterStorageTransferEntry]) -> Result<(), String> {
    if entries.is_empty() {
        return Err("chapter media: chapter storage transfer is empty".to_string());
    }
    let mut entry_ids = HashSet::new();
    let mut sources = HashSet::new();
    let mut targets = HashSet::new();
    for entry in entries {
        if entry.entry_id.trim().is_empty() || !entry_ids.insert(entry.entry_id.clone()) {
            return Err("chapter media: duplicate or empty transfer entry id".to_string());
        }
        let source = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
        let target = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
        if source == target {
            return Err("chapter media: transfer source and target must differ".to_string());
        }
        if !sources.insert(source) {
            return Err("chapter media: duplicate transfer source".to_string());
        }
        if !targets.insert(target) {
            return Err("chapter media: duplicate target in chapter storage transfer".to_string());
        }
    }
    Ok(())
}

fn prepare_overlapping_chapter_storage_transfer_at_root(
    root: &Path,
    entries: Vec<ChapterStorageTransferEntry>,
    token: &str,
) -> Result<ChapterStorageTransferPreparation, String> {
    let rollback_intent = ChapterStorageTransferPreparation {
        token: token.to_string(),
        entries: entries
            .iter()
            .map(|entry| ChapterStorageTransferPreparedEntry {
                entry_id: entry.entry_id.clone(),
                source_relative_dir: entry.source_relative_dir.clone(),
                target_relative_dir: entry.target_relative_dir.clone(),
                outcome: ChapterStorageTransferOutcome::CopiedSource,
                replaced_target: false,
                content_file: None,
                content_bytes: 0,
                media_bytes: 0,
            })
            .collect(),
    };
    let targets = entries
        .iter()
        .map(|entry| safe_chapter_storage_relative_dir(&entry.target_relative_dir))
        .collect::<Result<HashSet<_>, _>>()?;

    let result = (|| -> Result<ChapterStorageTransferPreparation, String> {
        let mut staged = Vec::with_capacity(entries.len());
        // Phase 1: copy every downloaded source into its target's sibling stage before touching
        // any live chapter directory so overlapping shifts/permutations never lose a source.
        for entry in entries {
            let source_relative = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
            let target_relative = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
            let source = root.join(&source_relative);
            let target = root.join(&target_relative);
            if storage_metadata(&source, "chapter media: inspect transfer source")?.is_none() {
                staged.push((entry, source_relative, source, target, None));
                continue;
            }
            let source_artifacts = inspect_transfer_artifacts(&source)?.ok_or_else(|| {
                "chapter media: transfer source has unfinished content".to_string()
            })?;
            let target_parent = target
                .parent()
                .ok_or_else(|| "chapter media: transfer target has no parent".to_string())?;
            fs::create_dir_all(target_parent)
                .map_err(|err| format!("chapter media: create transfer target parent: {err}"))?;
            validate_storage_path_ancestors(root, &target_relative)?;
            let stage = transfer_sibling_path(&target, token, "stage")?;
            copy_storage_tree(&source, &stage)?;
            let marker = transfer_marker_path(&stage, token)?;
            if storage_metadata(&marker, "chapter media: inspect transfer marker")?.is_some() {
                return Err(
                    "chapter media: transfer marker already exists in copied source".to_string(),
                );
            }
            fs::write(&marker, token)
                .map_err(|err| format!("chapter media: write transfer marker: {err}"))?;
            let staged_artifacts = inspect_transfer_artifacts(&stage)?.ok_or_else(|| {
                "chapter media: copied transfer stage has no final content".to_string()
            })?;
            if staged_artifacts.content_bytes != source_artifacts.content_bytes
                || staged_artifacts.media_bytes != source_artifacts.media_bytes
            {
                return Err(
                    "chapter media: copied transfer stage failed artifact verification".to_string(),
                );
            }
            staged.push((entry, source_relative, source, target, Some(stage)));
        }

        // Phase 2a: move every existing source that is also a target into its sibling backup so
        // every target path is vacant before publishing stages and rollback can restore it.
        for (_, source_relative, source, _, _) in &staged {
            if targets.contains(source_relative)
                && storage_metadata(source, "chapter media: inspect transfer source")?.is_some()
            {
                let backup = transfer_sibling_path(source, token, "backup")?;
                fs::rename(source, &backup).map_err(|err| {
                    format!("chapter media: backup overlapped transfer source: {err}")
                })?;
            }
        }

        // Phase 2b: publish all staged copies into their now-vacant target paths.
        let mut prepared_entries = Vec::with_capacity(staged.len());
        for (entry, _, _, target, stage) in staged {
            let Some(stage) = stage else {
                prepared_entries.push(transfer_prepared_entry(
                    root,
                    entry,
                    ChapterStorageTransferOutcome::SourceNotDownloaded,
                    false,
                    None,
                )?);
                continue;
            };
            if storage_metadata(&target, "chapter media: inspect transfer target")?.is_some() {
                return Err(
                    "chapter media: transfer target appeared during preparation".to_string(),
                );
            }
            fs::rename(&stage, &target)
                .map_err(|err| format!("chapter media: publish chapter storage transfer: {err}"))?;
            let target_artifacts = inspect_transfer_artifacts(&target)?.ok_or_else(|| {
                "chapter media: published transfer target has no final content".to_string()
            })?;
            prepared_entries.push(transfer_prepared_entry(
                root,
                entry,
                ChapterStorageTransferOutcome::CopiedSource,
                false,
                Some(target_artifacts),
            )?);
        }

        Ok(ChapterStorageTransferPreparation {
            token: token.to_string(),
            entries: prepared_entries,
        })
    })();

    match result {
        Ok(preparation) => Ok(preparation),
        Err(error) => match rollback_chapter_storage_transfer_at_root(root, &rollback_intent) {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(format!(
                "{error}; chapter storage transfer rollback failed: {rollback_error}"
            )),
        },
    }
}

pub(crate) fn prepare_chapter_storage_transfer_at_root(
    root: &Path,
    entries: Vec<ChapterStorageTransferEntry>,
    token: &str,
    require_empty_targets: bool,
    move_source: bool,
) -> Result<ChapterStorageTransferPreparation, String> {
    validate_transfer_token(token)?;
    validate_transfer_entries(&entries)?;
    fs::create_dir_all(root)
        .map_err(|err| format!("chapter media: create storage root for transfer: {err}"))?;
    let mut has_overlap = false;
    if require_empty_targets || move_source {
        let sources = entries
            .iter()
            .map(|entry| safe_chapter_storage_relative_dir(&entry.source_relative_dir))
            .collect::<Result<HashSet<_>, _>>()?;
        for entry in &entries {
            let source_relative = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
            let target_relative = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
            let target_is_source = sources.contains(&target_relative);
            if target_is_source {
                if move_source {
                    return Err(
                        "chapter media: transfer sources and targets must be disjoint".to_string(),
                    );
                }
                has_overlap = true;
            }
            validate_storage_path_ancestors(root, &source_relative)?;
            validate_storage_path_ancestors(root, &target_relative)?;
            let source = root.join(&source_relative);
            let target = root.join(&target_relative);
            if require_empty_targets
                && !target_is_source
                && storage_metadata(&target, "chapter media: inspect transfer target")?.is_some()
            {
                return Err("chapter media: transfer target must be absent".to_string());
            }
            for kind in ["stage", "backup"] {
                let workspace = transfer_sibling_path(&target, token, kind)?;
                if storage_metadata(&workspace, "chapter media: inspect transfer workspace")?
                    .is_some()
                {
                    return Err(
                        "chapter media: chapter storage transfer workspace already exists"
                            .to_string(),
                    );
                }
            }
            if let Some(metadata) =
                storage_metadata(&source, "chapter media: inspect transfer source")?
            {
                if !metadata.is_dir() {
                    return Err("chapter media: transfer source is not a directory".to_string());
                }
                validate_storage_tree_without_symlinks(&source)?;
                // A move leaves an unfinished download behind as not downloaded, like a copy does.
                if require_empty_targets && inspect_transfer_artifacts(&source)?.is_none() {
                    return Err("chapter media: transfer source has unfinished content".to_string());
                }
            }
        }
    }
    ensure_contents_nomedia(root)?;
    if has_overlap {
        return prepare_overlapping_chapter_storage_transfer_at_root(root, entries, token);
    }
    let mut direct_moves = Vec::new();
    if move_source {
        for entry in &entries {
            let target = root.join(safe_chapter_storage_relative_dir(&entry.target_relative_dir)?);
            if storage_metadata(&target, "chapter media: inspect transfer target")?.is_none() {
                direct_moves.push(entry.entry_id.clone());
            }
        }
        if !direct_moves.is_empty() {
            write_direct_move_ledger(root, token, &direct_moves)?;
        }
    }
    let direct_moves: HashSet<String> = direct_moves.into_iter().collect();
    let mut preparation = ChapterStorageTransferPreparation {
        token: token.to_string(),
        entries: Vec::with_capacity(entries.len()),
    };
    for entry in entries {
        let direct_move = direct_moves.contains(&entry.entry_id);
        match prepare_chapter_storage_transfer_entry_at_root(
            root,
            entry,
            token,
            require_empty_targets,
            move_source,
            direct_move,
        ) {
            Ok(prepared) => preparation.entries.push(prepared),
            Err(error) => {
                return match rollback_chapter_storage_transfer_at_root(root, &preparation) {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(format!(
                        "{error}; chapter storage transfer rollback failed: {rollback_error}"
                    )),
                };
            }
        }
    }
    Ok(preparation)
}

fn validate_transfer_preparation(
    preparation: &ChapterStorageTransferPreparation,
) -> Result<(), String> {
    validate_transfer_token(&preparation.token)?;
    let entries = preparation
        .entries
        .iter()
        .map(|entry| ChapterStorageTransferEntry {
            entry_id: entry.entry_id.clone(),
            source_relative_dir: entry.source_relative_dir.clone(),
            target_relative_dir: entry.target_relative_dir.clone(),
        })
        .collect::<Vec<_>>();
    validate_transfer_entries(&entries)
}

pub(crate) fn finalize_chapter_storage_transfer_at_root(
    root: &Path,
    preparation: &ChapterStorageTransferPreparation,
) -> Result<(), String> {
    validate_transfer_preparation(preparation)?;
    let targets = preparation
        .entries
        .iter()
        .map(|entry| safe_chapter_storage_relative_dir(&entry.target_relative_dir))
        .collect::<Result<HashSet<_>, _>>()?;

    let mut validated = Vec::with_capacity(preparation.entries.len());
    for entry in &preparation.entries {
        let source_relative = safe_chapter_storage_relative_dir(&entry.source_relative_dir)?;
        let target_relative = safe_chapter_storage_relative_dir(&entry.target_relative_dir)?;
        validate_storage_path_ancestors(root, &source_relative)?;
        validate_storage_path_ancestors(root, &target_relative)?;
        let source = root.join(&source_relative);
        let target = root.join(&target_relative);
        if matches!(
            entry.outcome,
            ChapterStorageTransferOutcome::CopiedSource | ChapterStorageTransferOutcome::MovedSource
        ) {
            if inspect_transfer_artifacts(&target)?.is_none() {
                return Err(
                    "chapter media: cannot finalize transfer without final target content"
                        .to_string(),
                );
            }
            if entry.outcome == ChapterStorageTransferOutcome::CopiedSource {
                let old_source_present = if targets.contains(&source_relative) {
                    let source_backup =
                        transfer_sibling_path(&source, &preparation.token, "backup")?;
                    storage_metadata(
                        &source_backup,
                        "chapter media: inspect finalized transfer backup",
                    )?
                    .is_some()
                } else {
                    storage_metadata(&source, "chapter media: inspect finalized transfer source")?
                        .is_some()
                };
                if old_source_present && !has_transfer_marker(&target, &preparation.token)? {
                    return Err(
                        "chapter media: cannot finalize an unmarked transfer target".to_string(),
                    );
                }
            }
        }
        validated.push((entry, source_relative, source, target));
    }

    // Remove old non-target sources, stages, and backups before clearing target markers so
    // repeated finalization after a mid-cleanup interruption remains verifiable and idempotent.
    for (entry, source_relative, source, target) in &validated {
        let stage = transfer_sibling_path(target, &preparation.token, "stage")?;
        let backup = transfer_sibling_path(target, &preparation.token, "backup")?;
        if entry.outcome == ChapterStorageTransferOutcome::CopiedSource
            && !targets.contains(source_relative)
            && storage_metadata(source, "chapter media: inspect finalized transfer source")?
                .is_some()
        {
            remove_transfer_path(source, "chapter media: remove finalized transfer source")?;
        }
        remove_transfer_path(&stage, "chapter media: remove finalized transfer stage")?;
        remove_transfer_path(&backup, "chapter media: remove finalized transfer backup")?;
    }

    for (entry, _, _, target) in &validated {
        if matches!(
            entry.outcome,
            ChapterStorageTransferOutcome::CopiedSource | ChapterStorageTransferOutcome::MovedSource
        ) {
            remove_transfer_path(
                &transfer_marker_path(target, &preparation.token)?,
                "chapter media: remove finalized transfer marker",
            )?;
        }
    }
    remove_transfer_path(
        &direct_move_ledger_path(root, &preparation.token)?,
        "chapter media: remove finalized direct move ledger",
    )
}

pub(crate) fn rollback_chapter_storage_transfer_at_root(
    root: &Path,
    preparation: &ChapterStorageTransferPreparation,
) -> Result<(), String> {
    validate_transfer_preparation(preparation)?;
    let direct_moves = read_direct_move_ledger(root, &preparation.token)?;
    for entry in preparation.entries.iter().rev() {
        if entry.outcome == ChapterStorageTransferOutcome::KeptTarget {
            continue;
        }
        let raw_entry = ChapterStorageTransferEntry {
            entry_id: entry.entry_id.clone(),
            source_relative_dir: entry.source_relative_dir.clone(),
            target_relative_dir: entry.target_relative_dir.clone(),
        };
        rollback_transfer_entry(root, &raw_entry, &preparation.token)?;
        if matches!(
            entry.outcome,
            ChapterStorageTransferOutcome::CopiedSource | ChapterStorageTransferOutcome::MovedSource
        ) && direct_moves.contains(&raw_entry.entry_id)
        {
            restore_direct_move(root, &raw_entry)?;
        }
    }
    remove_transfer_path(
        &direct_move_ledger_path(root, &preparation.token)?,
        "chapter media: remove rolled back direct move ledger",
    )
}

#[tauri::command]
pub async fn chapter_storage_prepare_transfer(
    app: AppHandle,
    entries: Vec<ChapterStorageTransferEntry>,
    token: Option<String>,
    require_empty_targets: Option<bool>,
    move_source: Option<bool>,
) -> Result<ChapterStorageTransferPreparation, String> {
    chapter_media_blocking("prepare chapter storage transfer", move || {
        let root = media_root(&app)?;
        let token = token.unwrap_or_else(chapter_storage_transfer_token);
        let preparation = prepare_chapter_storage_transfer_at_root(
            &root,
            entries,
            &token,
            require_empty_targets.unwrap_or(false),
            move_source.unwrap_or(false),
        )?;
        Ok(preparation)
    })
    .await
}

#[tauri::command]
pub async fn chapter_storage_finalize_transfer(
    app: AppHandle,
    preparation: ChapterStorageTransferPreparation,
) -> Result<(), String> {
    chapter_media_blocking("finalize chapter storage transfer", move || {
        let root = media_root(&app)?;
        finalize_chapter_storage_transfer_at_root(&root, &preparation)
    })
    .await
}

#[tauri::command]
pub async fn chapter_storage_rollback_transfer(
    app: AppHandle,
    preparation: ChapterStorageTransferPreparation,
) -> Result<(), String> {
    chapter_media_blocking("rollback chapter storage transfer", move || {
        let root = media_root(&app)?;
        rollback_chapter_storage_transfer_at_root(&root, &preparation)
    })
    .await
}

#[tauri::command]
pub async fn chapter_storage_remove_dir(
    app: AppHandle,
    relative_dir: String,
) -> Result<(), String> {
    chapter_media_blocking("remove storage dir", move || {
        chapter_storage_remove_dir_sync(app, relative_dir)
    })
    .await
}

pub(crate) fn remove_chapter_storage_dir_at_root(
    media_root: &Path,
    relative_dir: &str,
) -> Result<(), String> {
    let relative_dir = safe_chapter_storage_removal_relative_dir(relative_dir)?;
    let path = media_root.join(&relative_dir);
    if storage_metadata(media_root, "chapter media: inspect storage root")?.is_some() {
        validate_storage_path_ancestors(media_root, &relative_dir)?;
        remove_transfer_path(&path, "chapter media: remove chapter storage dir")?;
    }
    super::work_metadata::forget_chapter_directories_under(&path)
}

fn chapter_storage_remove_dir_sync(app: AppHandle, relative_dir: String) -> Result<(), String> {
    let media_root = media_root(&app)?;
    remove_chapter_storage_dir_at_root(&media_root, &relative_dir)
}

pub(crate) fn chapter_storage_dir_exists_at_root(
    root: &Path,
    relative_dir: &str,
) -> Result<bool, String> {
    let relative = safe_chapter_storage_relative_dir(relative_dir)?;
    if storage_metadata(root, "chapter media: inspect storage root")?.is_none() {
        return Ok(false);
    }
    validate_storage_path_ancestors(root, &relative)?;
    match storage_metadata(&root.join(&relative), "chapter media: inspect chapter storage dir")? {
        None => Ok(false),
        Some(metadata) if metadata.is_dir() => Ok(true),
        Some(_) => Err("chapter media: chapter storage path is not a directory".to_string()),
    }
}

pub(crate) fn rename_chapter_storage_dir_at_root(
    root: &Path,
    from_relative_dir: &str,
    to_relative_dir: &str,
) -> Result<(), String> {
    let from_relative = safe_chapter_storage_relative_dir(from_relative_dir)?;
    let to_relative = safe_chapter_storage_relative_dir(to_relative_dir)?;
    if from_relative == to_relative {
        return Ok(());
    }
    validate_storage_path_ancestors(root, &from_relative)?;
    validate_storage_path_ancestors(root, &to_relative)?;
    let from_path = root.join(&from_relative);
    let to_path = root.join(&to_relative);
    let from_meta = storage_metadata(&from_path, "chapter media: inspect chapter storage source")?
        .ok_or_else(|| "chapter media: chapter storage source does not exist".to_string())?;
    if !from_meta.is_dir() {
        return Err("chapter media: old chapter storage path is not a directory".to_string());
    }
    validate_storage_tree_without_symlinks(&from_path)?;
    if storage_metadata(&to_path, "chapter media: inspect chapter storage target")?.is_some() {
        return Err("chapter media: chapter storage target already exists".to_string());
    }
    if let Some(parent) = to_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("chapter media: create relocated storage parent: {err}"))?;
    }
    validate_storage_path_ancestors(root, &to_relative)?;
    fs::rename(&from_path, &to_path)
        .map_err(|err| format!("chapter media: relocate chapter storage dir: {err}"))
}

pub(crate) fn undo_rename_chapter_storage_dir_at_root(
    root: &Path,
    from_relative_dir: &str,
    to_relative_dir: &str,
) -> Result<(), String> {
    let from_relative = safe_chapter_storage_relative_dir(from_relative_dir)?;
    let to_relative = safe_chapter_storage_relative_dir(to_relative_dir)?;
    if !root.is_dir() {
        return Err(format!(
            "metadata undo needs storage folder '{}'",
            root.display()
        ));
    }
    validate_storage_path_ancestors(root, &from_relative)?;
    validate_storage_path_ancestors(root, &to_relative)?;
    let from_path = root.join(&from_relative);
    let to_path = root.join(&to_relative);
    let from_meta = storage_metadata(&from_path, "chapter media: inspect rollback source")?;
    let to_meta = storage_metadata(&to_path, "chapter media: inspect rollback target")?;
    match (from_meta, to_meta) {
        (Some(_), None) => Ok(()),
        (None, Some(meta)) => {
            if !meta.is_dir() {
                return Err(
                    "chapter media: chapter storage rollback target is not a directory".to_string(),
                );
            }
            validate_storage_tree_without_symlinks(&to_path)?;
            if let Some(parent) = from_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("chapter media: recreate rollback parent: {err}"))?;
            }
            fs::rename(&to_path, &from_path)
                .map_err(|err| format!("chapter media: restore chapter storage dir: {err}"))
        }
        (Some(_), Some(_)) => Err(
            "chapter media: cannot restore chapter storage dir over an occupied path".to_string(),
        ),
        (None, None) => {
            Err("chapter media: chapter storage dir disappeared before rollback".to_string())
        }
    }
}

pub(crate) fn list_chapter_storage_child_dirs_at_root(
    root: &Path,
    novel_relative_dir: &str,
) -> Result<Vec<String>, String> {
    let novel_relative = safe_content_storage_relative_dir(novel_relative_dir, &[3])?;
    if storage_metadata(root, "chapter media: inspect storage root")?.is_none() {
        return Ok(Vec::new());
    }
    validate_storage_path_ancestors(root, &novel_relative)?;
    let path = root.join(&novel_relative);
    let Some(metadata) = storage_metadata(&path, "chapter media: inspect novel storage dir")?
    else {
        return Ok(Vec::new());
    };
    if !metadata.is_dir() {
        return Err("chapter media: novel storage path is not a directory".to_string());
    }
    let mut dirs = Vec::new();
    for entry in fs::read_dir(&path).map_err(|err| format!("chapter media: read dir: {err}"))? {
        let entry = entry.map_err(|err| format!("chapter media: read entry: {err}"))?;
        let file_type = entry
            .file_type()
            .map_err(|err| format!("chapter media: read entry type: {err}"))?;
        if file_type.is_symlink() {
            return Err("chapter media: symbolic links are not allowed".to_string());
        }
        if file_type.is_dir() {
            dirs.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    dirs.sort();
    Ok(dirs)
}

#[cfg(test)]
#[path = "transfer_tests.rs"]
mod tests;
