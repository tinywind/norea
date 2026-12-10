use super::super::paths::{
    CHAPTER_MEDIA_MANIFEST_FILE, CHAPTER_PARTIAL_CONTENT_FILE, MEDIA_ARCHIVE_FILE,
    MEDIA_DOWNLOAD_DIR,
};
use super::super::types::{ChapterStorageTransferEntry, ChapterStorageTransferOutcome};
use super::*;
use std::{fs, path::Path};

fn transfer_entry(entry_id: &str, source: &str, target: &str) -> ChapterStorageTransferEntry {
    ChapterStorageTransferEntry {
        entry_id: entry_id.to_string(),
        source_relative_dir: source.to_string(),
        target_relative_dir: target.to_string(),
    }
}

fn write_downloaded_chapter(root: &Path, relative_dir: &str, body: &[u8]) {
    let chapter_dir = root.join(relative_dir);
    fs::create_dir_all(chapter_dir.join(MEDIA_DOWNLOAD_DIR)).expect("create chapter storage");
    fs::write(chapter_dir.join("content.html"), body).expect("write chapter content");
    fs::write(
        chapter_dir.join(MEDIA_DOWNLOAD_DIR).join("page.png"),
        b"image",
    )
    .expect("write chapter media");
    fs::write(chapter_dir.join(MEDIA_ARCHIVE_FILE), b"archive").expect("write media archive");
    fs::write(chapter_dir.join(CHAPTER_MEDIA_MANIFEST_FILE), b"manifest")
        .expect("write media manifest");
}

#[test]
fn chapter_storage_move_restores_the_original_directory_on_rollback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/source-a/a/1";
    let target = "contents/source-b/b/2";
    write_downloaded_chapter(dir.path(), source, b"source body");
    let preparation = prepare_chapter_storage_transfer_at_root(
        dir.path(), vec![transfer_entry("1", source, target)], "move-1", false, true,
    ).expect("prepare move");
    assert!(!dir.path().join(source).exists(), "moves must not retain a byte copy");
    assert_eq!(fs::read(dir.path().join(target).join("content.html")).unwrap(), b"source body");
    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation).expect("rollback move");
    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation).expect("repeat rollback");
    assert_eq!(fs::read(dir.path().join(source).join("content.html")).unwrap(), b"source body");
    assert!(!dir.path().join(target).exists());
}

#[test]
fn interrupted_move_recovers_from_the_plan_without_a_native_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let source = "contents/source-a/a/1";
    let target = "contents/source-b/b/2";
    let entry = transfer_entry("1", source, target);
    write_downloaded_chapter(dir.path(), source, b"only body");
    fs::create_dir_all(dir.path().join(target).parent().unwrap()).unwrap();
    fs::write(transfer_marker_path(&dir.path().join(source), "interrupted").unwrap(), MOVE_MARKER).unwrap();
    let stage = transfer_sibling_path(&dir.path().join(target), "interrupted", "stage").unwrap();
    fs::rename(dir.path().join(source), &stage).unwrap();
    rollback_transfer_entry(dir.path(), &entry, "interrupted").unwrap();
    rollback_transfer_entry(dir.path(), &entry, "interrupted").unwrap();
    assert_eq!(fs::read(dir.path().join(source).join("content.html")).unwrap(), b"only body");
    assert!(!stage.exists());
}

#[test]
fn moved_chapter_rollback_preserves_both_bodies_when_source_is_occupied() {
    let dir = tempfile::tempdir().unwrap();
    let source = "contents/source-a/a/1";
    let target = "contents/source-b/b/2";
    write_downloaded_chapter(dir.path(), source, b"moved body");
    let preparation = prepare_chapter_storage_transfer_at_root(dir.path(), vec![transfer_entry("1", source, target)], "occupied", false, true).unwrap();
    write_downloaded_chapter(dir.path(), source, b"new source body");
    assert!(rollback_chapter_storage_transfer_at_root(dir.path(), &preparation).unwrap_err().contains("occupied source"));
    assert_eq!(fs::read(dir.path().join(source).join("content.html")).unwrap(), b"new source body");
    assert_eq!(fs::read(dir.path().join(target).join("content.html")).unwrap(), b"moved body");
}

#[test]
fn move_rollback_removes_an_incomplete_marker_without_deleting_the_source() {
    let dir = tempfile::tempdir().unwrap();
    let source = "contents/source-a/a/1";
    let entry = transfer_entry("1", source, "contents/source-b/b/2");
    write_downloaded_chapter(dir.path(), source, b"original body");
    fs::write(transfer_marker_path(&dir.path().join(source), "marker").unwrap(), b"{").unwrap();
    rollback_transfer_entry(dir.path(), &entry, "marker").unwrap();
    assert_eq!(fs::read(dir.path().join(source).join("content.html")).unwrap(), b"original body");
}

#[test]
fn moved_chapter_finalization_keeps_the_only_body_and_clears_its_marker() {
    let dir = tempfile::tempdir().unwrap();
    let source = "contents/source-a/a/1";
    let target = "contents/source-b/b/2";
    write_downloaded_chapter(dir.path(), source, b"moved body");
    let preparation = prepare_chapter_storage_transfer_at_root(dir.path(), vec![transfer_entry("1", source, target)], "final", false, true).unwrap();
    finalize_chapter_storage_transfer_at_root(dir.path(), &preparation).unwrap();
    finalize_chapter_storage_transfer_at_root(dir.path(), &preparation).unwrap();
    assert!(!dir.path().join(source).exists());
    assert!(!has_transfer_marker(&dir.path().join(target), "final").unwrap());
    assert_eq!(fs::read(dir.path().join(target).join("content.html")).unwrap(), b"moved body");
}

#[test]
fn finalization_retains_a_move_stage_when_the_final_target_is_missing() {
    let dir = tempfile::tempdir().unwrap();
    let source = "contents/source-a/a/1";
    let target = "contents/source-b/b/2";
    write_downloaded_chapter(dir.path(), source, b"only body");
    let preparation = prepare_chapter_storage_transfer_at_root(dir.path(), vec![transfer_entry("1", source, target)], "stage", false, true).unwrap();
    let stage = transfer_sibling_path(&dir.path().join(target), "stage", "stage").unwrap();
    fs::rename(dir.path().join(target), &stage).unwrap();
    assert!(finalize_chapter_storage_transfer_at_root(dir.path(), &preparation).is_err());
    assert_eq!(fs::read(stage.join("content.html")).unwrap(), b"only body");
}

#[test]
fn move_into_absent_targets_renames_each_chapter_once_and_reports_its_artifacts() {
    let dir = tempfile::tempdir().unwrap();
    let entries = vec![
        transfer_entry("1", "contents/source-a/a/1", "contents/source-b/b/11"),
        transfer_entry("2", "contents/source-a/a/2", "contents/source-b/b/12"),
    ];
    write_downloaded_chapter(dir.path(), "contents/source-a/a/1", b"one");
    write_downloaded_chapter(dir.path(), "contents/source-a/a/2", b"two");
    let preparation = prepare_chapter_storage_transfer_at_root(dir.path(), entries, "direct", false, true).unwrap();
    for (entry, body) in preparation.entries.iter().zip([b"one", b"two"]) {
        assert_eq!(entry.outcome, ChapterStorageTransferOutcome::MovedSource);
        assert!(!entry.replaced_target);
        assert_eq!(entry.content_file.as_deref(), Some(format!("{}/content.html", entry.target_relative_dir).as_str()));
        assert_eq!((entry.content_bytes, entry.media_bytes), (3, 12));
        let target = dir.path().join(&entry.target_relative_dir);
        assert_eq!(fs::read(target.join("content.html")).unwrap(), body);
        assert!(!has_transfer_marker(&target, "direct").unwrap(), "a direct move leaves no chapter marker");
        assert!(!dir.path().join(&entry.source_relative_dir).exists());
    }
    let ledger = direct_move_ledger_path(dir.path(), "direct").unwrap();
    assert!(ledger.is_file());
    finalize_chapter_storage_transfer_at_root(dir.path(), &preparation).unwrap();
    assert!(!ledger.exists());
    assert_eq!(fs::read(dir.path().join("contents/source-b/b/12/content.html")).unwrap(), b"two");
}

#[test]
fn interrupted_direct_move_recovers_from_the_plan_without_a_native_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let entries = vec![
        transfer_entry("1", "contents/source-a/a/1", "contents/source-b/b/11"),
        transfer_entry("2", "contents/source-a/a/2", "contents/source-b/b/12"),
        transfer_entry("3", "contents/source-a/a/3", "contents/source-b/b/13"),
    ];
    write_downloaded_chapter(dir.path(), "contents/source-a/a/1", b"moved");
    write_downloaded_chapter(dir.path(), "contents/source-a/a/2", b"not reached");
    write_downloaded_chapter(dir.path(), "contents/source-b/b/13", b"kept target");
    let receipt = prepare_chapter_storage_transfer_at_root(dir.path(), entries[..1].to_vec(), "cut", false, true).unwrap();
    // The app stopped after the first rename: only the recorded plan remains, with every entry assumed moved.
    let planned = ChapterStorageTransferPreparation {
        token: receipt.token,
        entries: entries.iter().map(|entry| ChapterStorageTransferPreparedEntry {
            entry_id: entry.entry_id.clone(),
            source_relative_dir: entry.source_relative_dir.clone(),
            target_relative_dir: entry.target_relative_dir.clone(),
            outcome: ChapterStorageTransferOutcome::MovedSource,
            replaced_target: true,
            content_file: Some(format!("{}/content.html", entry.target_relative_dir)),
            content_bytes: 0,
            media_bytes: 0,
        }).collect(),
    };
    rollback_chapter_storage_transfer_at_root(dir.path(), &planned).unwrap();
    rollback_chapter_storage_transfer_at_root(dir.path(), &planned).unwrap();
    assert_eq!(fs::read(dir.path().join("contents/source-a/a/1/content.html")).unwrap(), b"moved");
    assert_eq!(fs::read(dir.path().join("contents/source-a/a/2/content.html")).unwrap(), b"not reached");
    assert!(!dir.path().join("contents/source-b/b/11").exists());
    assert_eq!(fs::read(dir.path().join("contents/source-b/b/13/content.html")).unwrap(), b"kept target");
    assert!(!direct_move_ledger_path(dir.path(), "cut").unwrap().exists());
}

#[test]
fn move_leaves_an_unfinished_download_behind_as_not_downloaded() {
    let dir = tempfile::tempdir().unwrap();
    let finished = "contents/source-a/a/1";
    let unfinished = dir.path().join("contents/source-a/a/2");
    write_downloaded_chapter(dir.path(), finished, b"finished");
    fs::create_dir_all(unfinished.join(MEDIA_DOWNLOAD_DIR)).unwrap();
    fs::write(unfinished.join(CHAPTER_PARTIAL_CONTENT_FILE), b"partial").unwrap();
    let preparation = prepare_chapter_storage_transfer_at_root(dir.path(), vec![
        transfer_entry("1", finished, "contents/source-b/b/1"),
        transfer_entry("2", "contents/source-a/a/2", "contents/source-b/b/2"),
    ], "partial", false, true).unwrap();
    assert_eq!(preparation.entries[0].outcome, ChapterStorageTransferOutcome::MovedSource);
    assert_eq!(preparation.entries[1].outcome, ChapterStorageTransferOutcome::SourceNotDownloaded);
    assert_eq!(fs::read(unfinished.join(CHAPTER_PARTIAL_CONTENT_FILE)).unwrap(), b"partial");
    assert!(!dir.path().join("contents/source-b/b/2").exists());
}

#[test]
fn transfer_path_removal_accepts_an_entry_that_is_already_gone() {
    let dir = tempfile::tempdir().unwrap();
    remove_transfer_path(&dir.path().join("missing"), "remove").unwrap();
}

#[test]
fn chapter_storage_transfer_copies_the_complete_directory_before_finalize() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/source-a/novel-a/1";
    let target = "contents/source-b/novel-b/1";
    write_downloaded_chapter(dir.path(), source, b"source chapter");

    let preparation = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![transfer_entry("chapter-1", source, target)],
        "transfer-1",
        false,
        false,
    )
    .expect("prepare transfer");

    assert_eq!(
        preparation.entries[0].outcome,
        ChapterStorageTransferOutcome::CopiedSource
    );
    assert_eq!(preparation.entries[0].media_bytes, 12);
    assert!(dir.path().join(source).is_dir());
    assert_eq!(
        fs::read(dir.path().join(target).join("content.html")).expect("target content"),
        b"source chapter"
    );
    assert_eq!(
        fs::read(
            dir.path()
                .join(target)
                .join(MEDIA_DOWNLOAD_DIR)
                .join("page.png")
        )
        .expect("target media"),
        b"image"
    );
    assert!(dir.path().join(target).join(MEDIA_ARCHIVE_FILE).is_file());
    assert!(dir
        .path()
        .join(target)
        .join(CHAPTER_MEDIA_MANIFEST_FILE)
        .is_file());

    finalize_chapter_storage_transfer_at_root(dir.path(), &preparation).expect("finalize transfer");
    finalize_chapter_storage_transfer_at_root(dir.path(), &preparation)
        .expect("finalize transfer again");
    assert!(!dir.path().join(source).exists());
    assert!(dir.path().join(target).is_dir());
}

#[test]
fn chapter_storage_transfer_keeps_an_existing_target_download() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/source-a/novel-a/1";
    let target = "contents/source-b/novel-b/1";
    write_downloaded_chapter(dir.path(), source, b"source chapter");
    write_downloaded_chapter(dir.path(), target, b"target chapter");

    let preparation = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![transfer_entry("chapter-1", source, target)],
        "transfer-2",
        false,
        false,
    )
    .expect("prepare transfer");

    assert_eq!(
        preparation.entries[0].outcome,
        ChapterStorageTransferOutcome::KeptTarget
    );
    assert_eq!(
        fs::read(dir.path().join(target).join("content.html")).expect("target content"),
        b"target chapter"
    );
    assert!(dir.path().join(source).is_dir());
}

#[test]
fn chapter_storage_transfer_restores_an_invalid_target_on_rollback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/source-a/novel-a/1";
    let target = "contents/source-b/novel-b/1";
    write_downloaded_chapter(dir.path(), source, b"source chapter");
    fs::create_dir_all(dir.path().join(target)).expect("create partial target");
    fs::write(
        dir.path().join(target).join(CHAPTER_PARTIAL_CONTENT_FILE),
        b"partial",
    )
    .expect("write partial target");

    let preparation = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![transfer_entry("chapter-1", source, target)],
        "transfer-3",
        false,
        false,
    )
    .expect("prepare transfer");

    assert!(preparation.entries[0].replaced_target);
    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation).expect("rollback transfer");
    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation)
        .expect("rollback transfer again");
    assert!(dir.path().join(source).is_dir());
    assert_eq!(
        fs::read(dir.path().join(target).join(CHAPTER_PARTIAL_CONTENT_FILE))
            .expect("restored partial target"),
        b"partial"
    );
    assert!(!dir.path().join(target).join("content.html").exists());
}

#[test]
fn repeated_transfer_rollback_does_not_remove_a_new_target_download() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/source-a/novel-a/1";
    let target = "contents/source-b/novel-b/1";
    write_downloaded_chapter(dir.path(), source, b"source chapter");
    let preparation = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![transfer_entry("chapter-1", source, target)],
        "transfer-retry",
        false,
        false,
    )
    .expect("prepare transfer");

    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation).expect("rollback transfer");
    write_downloaded_chapter(dir.path(), target, b"new target chapter");
    rollback_chapter_storage_transfer_at_root(dir.path(), &preparation)
        .expect("repeat rollback transfer");

    assert_eq!(
        fs::read(dir.path().join(target).join("content.html")).expect("new target content"),
        b"new target chapter"
    );
}

#[test]
fn chapter_storage_transfer_rejects_invalid_and_duplicate_target_paths() {
    assert!(safe_chapter_storage_relative_dir("contents/source/novel").is_err());
    assert!(safe_chapter_storage_relative_dir("chapter-media/source/novel/chapter").is_err());
    assert!(safe_chapter_storage_relative_dir("contents/source/../novel/chapter").is_err());
    assert!(safe_chapter_storage_removal_relative_dir("contents/source/novel").is_ok());
    assert!(safe_chapter_storage_removal_relative_dir("contents/source").is_err());

    let dir = tempfile::tempdir().expect("tempdir");
    let source_one = "contents/source-a/novel-a/1";
    let source_two = "contents/source-a/novel-a/2";
    let target = "contents/source-b/novel-b/1";
    write_downloaded_chapter(dir.path(), source_one, b"one");
    write_downloaded_chapter(dir.path(), source_two, b"two");

    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("chapter-1", source_one, target),
            transfer_entry("chapter-2", source_two, target),
        ],
        "transfer-4",
        false,
        false,
    )
    .expect_err("reject duplicate target");

    assert!(error.contains("duplicate target"));
    assert!(!dir.path().join(target).exists());
}

#[cfg(unix)]
#[test]
fn chapter_storage_transfer_rolls_back_prior_entries_after_copy_failure() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().expect("tempdir");
    let source_one = "contents/source-a/novel-a/1";
    let source_two = "contents/source-a/novel-a/2";
    let target_one = "contents/source-b/novel-b/1";
    let target_two = "contents/source-b/novel-b/2";
    write_downloaded_chapter(dir.path(), source_one, b"one");
    write_downloaded_chapter(dir.path(), source_two, b"two");
    symlink(
        dir.path().join(source_one).join("content.html"),
        dir.path().join(source_two).join("unsafe-link"),
    )
    .expect("create source symlink");

    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("chapter-1", source_one, target_one),
            transfer_entry("chapter-2", source_two, target_two),
        ],
        "transfer-5",
        false,
        false,
    )
    .expect_err("reject source symlink");

    assert!(error.contains("symbolic link"));
    assert!(!dir.path().join(target_one).exists());
    assert!(!dir.path().join(target_two).exists());
    assert!(dir.path().join(source_one).is_dir());
    assert!(dir.path().join(source_two).is_dir());
}

#[test]
fn strict_renumber_preflights_all_targets_before_copying() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source_one = "contents/bookkor/novel/900001";
    let source_two = "contents/bookkor/novel/900002";
    let target_one = "contents/bookkor/novel/1";
    let target_two = "contents/bookkor/novel/2";
    write_downloaded_chapter(dir.path(), source_one, b"first original");
    write_downloaded_chapter(dir.path(), source_two, b"second original");
    write_downloaded_chapter(dir.path(), target_two, b"unrelated target");

    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("one", source_one, target_one),
            transfer_entry("two", source_two, target_two),
        ],
        "renumber-target-conflict",
        true,
        false,
    )
    .expect_err("an occupied target must stop the whole plan");

    assert!(error.contains("target must be absent"));
    assert!(!dir.path().join(target_one).exists());
    assert_eq!(
        fs::read(dir.path().join(target_two).join("content.html")).expect("existing target"),
        b"unrelated target"
    );
    assert!(dir.path().join(source_one).is_dir());
    assert!(dir.path().join(source_two).is_dir());
}

#[test]
fn strict_renumber_preserves_unfinished_sources_before_copying() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source_one = "contents/bookkor/novel/900001";
    let source_two = "contents/bookkor/novel/900002";
    let target_one = "contents/bookkor/novel/1";
    let target_two = "contents/bookkor/novel/2";
    write_downloaded_chapter(dir.path(), source_one, b"first original");
    fs::create_dir_all(dir.path().join(source_two)).expect("partial source directory");
    let partial = dir
        .path()
        .join(source_two)
        .join(CHAPTER_PARTIAL_CONTENT_FILE);
    fs::write(&partial, b"irreplaceable unfinished download").expect("partial source");

    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("one", source_one, target_one),
            transfer_entry("two", source_two, target_two),
        ],
        "renumber-partial-source",
        true,
        false,
    )
    .expect_err("an unfinished source must not become an empty chapter");

    assert!(error.contains("unfinished content"));
    assert!(!dir.path().join(target_one).exists());
    assert!(!dir.path().join(target_two).exists());
    assert_eq!(
        fs::read(partial).expect("partial source remains"),
        b"irreplaceable unfinished download"
    );
}

#[test]
fn persisted_renumber_intent_recovers_without_the_native_receipt() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/bookkor/novel/900001";
    let target = "contents/bookkor/novel/1";
    let entry = transfer_entry("one", source, target);
    let token = "persisted-renumber-intent";
    write_downloaded_chapter(dir.path(), source, b"original chapter");

    let receipt =
        prepare_chapter_storage_transfer_at_root(dir.path(), vec![entry.clone()], token, true, false)
            .expect("prepare with persisted token");
    assert_eq!(receipt.token, token);
    let intent = ChapterStorageTransferPreparation {
        token: token.to_string(),
        entries: vec![transfer_prepared_entry(
            dir.path(),
            entry,
            ChapterStorageTransferOutcome::CopiedSource,
            false,
            None,
        )
        .expect("reconstruct rollback from durable intent")],
    };

    rollback_chapter_storage_transfer_at_root(dir.path(), &intent).expect("recover lost response");
    assert!(dir.path().join(source).is_dir());
    assert!(!dir.path().join(target).exists());
    write_downloaded_chapter(dir.path(), target, b"a later unrelated download");
    rollback_chapter_storage_transfer_at_root(dir.path(), &intent).expect("idempotent recovery");
    assert_eq!(
        fs::read(dir.path().join(target).join("content.html")).expect("unmarked target remains"),
        b"a later unrelated download"
    );
}

#[test]
fn persisted_renumber_intent_removes_only_its_interrupted_stage() {
    let dir = tempfile::tempdir().expect("tempdir");
    let source = "contents/bookkor/novel/900001";
    let target = "contents/bookkor/novel/1";
    let token = "interrupted-renumber";
    write_downloaded_chapter(dir.path(), source, b"original chapter");
    let own_stage =
        transfer_sibling_path(&dir.path().join(target), token, "stage").expect("stage path");
    let other_stage = transfer_sibling_path(&dir.path().join(target), "another-operation", "stage")
        .expect("other stage");
    fs::create_dir_all(&own_stage).expect("interrupted stage");
    fs::write(own_stage.join("content.html"), b"partial copy").expect("interrupted copy");
    fs::create_dir_all(&other_stage).expect("other operation stage");
    let intent = ChapterStorageTransferPreparation {
        token: token.to_string(),
        entries: vec![transfer_prepared_entry(
            dir.path(),
            transfer_entry("one", source, target),
            ChapterStorageTransferOutcome::CopiedSource,
            false,
            None,
        )
        .expect("durable intent")],
    };
    rollback_chapter_storage_transfer_at_root(dir.path(), &intent)
        .expect("recover interrupted copy");
    assert!(!own_stage.exists());
    assert!(other_stage.is_dir());
    assert!(dir.path().join(source).is_dir());
}

#[test]
fn move_source_still_rejects_crossed_paths_and_strict_renumber_retains_missing_sources() {
    let dir = tempfile::tempdir().expect("tempdir");
    let first = "contents/demo/novel/1";
    let second = "contents/demo/novel/2";
    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("one", first, second),
            transfer_entry("two", second, first),
        ],
        "move-cycle",
        false,
        true,
    )
    .expect_err("move_source cycles must stay disjoint");
    assert!(error.contains("disjoint"));

    let receipt = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![transfer_entry(
            "one",
            "contents/demo/novel/900001",
            first,
        )],
        "renumber-not-downloaded",
        true,
        false,
    )
    .expect("an absent source is a metadata-only chapter");
    assert_eq!(
        receipt.entries[0].outcome,
        ChapterStorageTransferOutcome::SourceNotDownloaded
    );
    assert!(!dir.path().join(first).exists());
}

#[test]
fn strict_renumber_supports_forward_overlapping_shift_with_idempotent_finalize_and_rollback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ch1 = "contents/demo/novel/1";
    let ch2 = "contents/demo/novel/2";
    let ch3 = "contents/demo/novel/3";
    let ch4 = "contents/demo/novel/4";
    write_downloaded_chapter(dir.path(), ch1, b"chapter-1");
    write_downloaded_chapter(dir.path(), ch2, b"chapter-2");
    write_downloaded_chapter(dir.path(), ch3, b"chapter-3");

    let entries = vec![
        transfer_entry("1", ch1, ch2),
        transfer_entry("2", ch2, ch3),
        transfer_entry("3", ch3, ch4),
    ];

    // Prepare and rollback: all originals restored intact.
    let prepared = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries.clone(),
        "shift-forward-rollback",
        true,
        false,
    )
    .expect("prepare overlapping forward shift");
    assert_eq!(
        fs::read(dir.path().join(ch2).join("content.html")).unwrap(),
        b"chapter-1"
    );
    assert_eq!(
        fs::read(dir.path().join(ch3).join("content.html")).unwrap(),
        b"chapter-2"
    );
    assert_eq!(
        fs::read(dir.path().join(ch4).join("content.html")).unwrap(),
        b"chapter-3"
    );
    rollback_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("rollback overlapping forward shift");
    rollback_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("idempotent repeat rollback");
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"chapter-1");
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"chapter-2");
    assert_eq!(fs::read(dir.path().join(ch3).join("content.html")).unwrap(), b"chapter-3");
    assert!(!dir.path().join(ch4).exists());

    // Prepare and finalize: ch1 removed, ch2..ch4 hold shifted content, repeat finalize is idempotent.
    let prepared = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries,
        "shift-forward-commit",
        true,
        false,
    )
    .expect("re-prepare overlapping forward shift");
    finalize_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("finalize overlapping forward shift");
    finalize_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("idempotent repeat finalize");
    assert!(!dir.path().join(ch1).exists());
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"chapter-1");
    assert_eq!(fs::read(dir.path().join(ch3).join("content.html")).unwrap(), b"chapter-2");
    assert_eq!(fs::read(dir.path().join(ch4).join("content.html")).unwrap(), b"chapter-3");
    for target in [ch2, ch3, ch4] {
        assert!(!has_transfer_marker(&dir.path().join(target), "shift-forward-commit").unwrap());
        assert!(!transfer_sibling_path(&dir.path().join(target), "shift-forward-commit", "backup").unwrap().exists());
        assert!(!transfer_sibling_path(&dir.path().join(target), "shift-forward-commit", "stage").unwrap().exists());
    }
}

#[test]
fn strict_renumber_supports_backward_shift_and_mixed_not_downloaded_overlap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ch1 = "contents/demo/novel/1";
    let ch2 = "contents/demo/novel/2";
    let ch3 = "contents/demo/novel/3";
    let ch4 = "contents/demo/novel/4";
    // ch1 downloaded, ch2 absent, ch3 downloaded, ch4 absent: shift +1 (1->2, 2->3, 3->4)
    write_downloaded_chapter(dir.path(), ch1, b"chapter-1");
    write_downloaded_chapter(dir.path(), ch3, b"chapter-3");

    let entries = vec![
        transfer_entry("1", ch1, ch2),
        transfer_entry("2", ch2, ch3),
        transfer_entry("3", ch3, ch4),
    ];

    // Rollback must restore ch3 from backup even though entry 2->3 had SourceNotDownloaded!
    let prepared = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries.clone(),
        "mixed-rollback",
        true,
        false,
    )
    .expect("prepare mixed overlap");
    assert_eq!(prepared.entries[1].outcome, ChapterStorageTransferOutcome::SourceNotDownloaded);
    assert!(!dir.path().join(ch3).exists());
    rollback_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("rollback mixed overlap");
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"chapter-1");
    assert!(!dir.path().join(ch2).exists());
    assert_eq!(fs::read(dir.path().join(ch3).join("content.html")).unwrap(), b"chapter-3");
    assert!(!dir.path().join(ch4).exists());

    // Finalize: ch1 and ch3 absent, ch2=chapter-1, ch4=chapter-3.
    let prepared = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries,
        "mixed-commit",
        true,
        false,
    )
    .expect("prepare mixed commit");
    finalize_chapter_storage_transfer_at_root(dir.path(), &prepared)
        .expect("finalize mixed commit");
    assert!(!dir.path().join(ch1).exists());
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"chapter-1");
    assert!(!dir.path().join(ch3).exists());
    assert_eq!(fs::read(dir.path().join(ch4).join("content.html")).unwrap(), b"chapter-3");

    // Backward shift (-1): 2->1, 3->2, 4->3
    let back_entries = vec![
        transfer_entry("2", ch2, ch1),
        transfer_entry("3", ch3, ch2),
        transfer_entry("4", ch4, ch3),
    ];
    let back_prepared = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        back_entries,
        "back-commit",
        true,
        false,
    )
    .expect("prepare backward shift");
    finalize_chapter_storage_transfer_at_root(dir.path(), &back_prepared)
        .expect("finalize backward shift");
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"chapter-1");
    assert!(!dir.path().join(ch2).exists());
    assert_eq!(fs::read(dir.path().join(ch3).join("content.html")).unwrap(), b"chapter-3");
    assert!(!dir.path().join(ch4).exists());
}

#[test]
fn strict_renumber_supports_bijective_swap_and_recovers_without_receipt() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ch1 = "contents/demo/novel/1";
    let ch2 = "contents/demo/novel/2";
    write_downloaded_chapter(dir.path(), ch1, b"first");
    write_downloaded_chapter(dir.path(), ch2, b"second");

    let entries = vec![
        transfer_entry("1", ch1, ch2),
        transfer_entry("2", ch2, ch1),
    ];
    let token = "swap-intent";
    let _receipt = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries.clone(),
        token,
        true,
        false,
    )
    .expect("prepare swap");

    // Simulate crash before receipt was saved; recover from durable intent.
    let intent = ChapterStorageTransferPreparation {
        token: token.to_string(),
        entries: entries
            .iter()
            .cloned()
            .map(|entry| {
                transfer_prepared_entry(
                    dir.path(),
                    entry,
                    ChapterStorageTransferOutcome::CopiedSource,
                    false,
                    None,
                )
                .unwrap()
            })
            .collect(),
    };
    rollback_chapter_storage_transfer_at_root(dir.path(), &intent)
        .expect("rollback swap from durable intent");
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"first");
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"second");

    // Now prepare and finalize swap.
    let receipt = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        entries,
        "swap-commit",
        true,
        false,
    )
    .expect("prepare swap commit");
    finalize_chapter_storage_transfer_at_root(dir.path(), &receipt)
        .expect("finalize swap commit");
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"second");
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"first");
}

#[test]
fn strict_renumber_overlapping_shift_still_rejects_unrelated_occupied_target() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ch1 = "contents/demo/novel/1";
    let ch2 = "contents/demo/novel/2";
    let ch3 = "contents/demo/novel/3";
    write_downloaded_chapter(dir.path(), ch1, b"chapter-1");
    write_downloaded_chapter(dir.path(), ch2, b"chapter-2");
    write_downloaded_chapter(dir.path(), ch3, b"unrelated-chapter-3");

    // ch1->ch2, ch2->ch3, where ch3 is NOT in sources!
    let error = prepare_chapter_storage_transfer_at_root(
        dir.path(),
        vec![
            transfer_entry("1", ch1, ch2),
            transfer_entry("2", ch2, ch3),
        ],
        "overlap-target-conflict",
        true,
        false,
    )
    .expect_err("unrelated occupied target must be rejected before copying");
    assert!(error.contains("target must be absent"));
    assert_eq!(fs::read(dir.path().join(ch1).join("content.html")).unwrap(), b"chapter-1");
    assert_eq!(fs::read(dir.path().join(ch2).join("content.html")).unwrap(), b"chapter-2");
    assert_eq!(fs::read(dir.path().join(ch3).join("content.html")).unwrap(), b"unrelated-chapter-3");
}
