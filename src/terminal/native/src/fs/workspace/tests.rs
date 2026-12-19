use super::super::display_path;
use super::super::platform;
use super::super::shell_grep::{ShellGrepOptions, ShellGrepResult, shell_grep};
use super::super::trigram::QueryPlan;
use notify::{Event, EventKind};
use std::collections::HashSet;
use std::fs::{self, File};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, atomic::AtomicBool};
use std::time::{Duration, Instant};

use super::index::*;
use super::manager::*;
use super::*;
use crate::fs::tests::Temp;

static RUN: AtomicBool = AtomicBool::new(false);

fn grep_opts(include_hidden: bool) -> ShellGrepOptions {
    ShellGrepOptions {
        respect_gitignore: true,
        literal: true,
        include_hidden,
        ..Default::default()
    }
}

fn grep(m: &WorkspaceManager, p: &Path, needle: &str) -> ShellGrepResult {
    shell_grep(m, p, needle, &grep_opts(false), &RUN).unwrap()
}

fn warm_files(m: &WorkspaceManager, p: &Path) -> Option<Vec<String>> {
    let root = fs::canonicalize(p).unwrap();
    let entries = m
        .warm_candidates_or_start(
            &root,
            &QueryPlan::FullScan,
            SearchScope::default(),
            |e| e.file,
            &RUN,
        )
        .unwrap()?;
    let mut files: Vec<String> = entries
        .into_iter()
        .map(|e| display_path(e.path.strip_prefix(&root).unwrap()).into_owned())
        .collect();
    files.sort_unstable();
    Some(files)
}

fn eventually(mut check: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(12);
    while !check() {
        assert!(Instant::now() < deadline, "workspace did not converge");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn detach_watcher_when_ready(ws: &Arc<WorkspaceIndex>) {
    // Stop live OS watcher callbacks once Ready so delayed setup events (such as
    // macOS FSEvents for `.git/info/exclude`) cannot race with synthetic dirty tests.
    eventually(|| {
        ws.watcher.lock().unwrap().take();
        let _ = std::mem::take(&mut *ws.dirty.lock().unwrap());
        // Some backends stop asynchronously. Wait for the callback to
        // release its reference before clearing the last pending events.
        ws.state.lock().unwrap().phase == Phase::Ready && Arc::strong_count(&ws.dirty) == 1
    });
    let _ = std::mem::take(&mut *ws.dirty.lock().unwrap());
}

#[test]
fn large_literals_are_pruned_and_refreshed_after_same_length_edits() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let padding = "abcdefghij\n".repeat(MAX_INDEXED_FILE_BYTES as usize / 11 + 1);
    let file = t.write("large.txt", format!("{padding}old_marker\n"));
    let m = WorkspaceManager::new().unwrap();
    let root = fs::canonicalize(&t.0).unwrap();
    let candidates = |literal: &str| {
        m.warm_candidates_or_start(
            &root,
            &super::super::trigram::plan_query(literal, true, false),
            SearchScope::default(),
            |e| e.file && e.path.ends_with("large.txt"),
            &RUN,
        )
        .unwrap()
        .map(|entries| entries.len())
    };
    eventually(|| candidates("new_marker") == Some(0));
    assert_eq!(grep(&m, &root, "old_marker").total_matches, 1);
    fs::write(&file, format!("{padding}new_marker\n")).unwrap();
    eventually(|| candidates("new_marker") == Some(1) && candidates("old_marker") == Some(0));
    assert_eq!(grep(&m, &root, "new_marker").total_matches, 1);
    assert_eq!(grep(&m, &root, "old_marker").total_matches, 0);
}

#[test]
fn identifier_search_matches_cold_walk_after_case_only_edits() {
    let t = Temp::new();
    t.write(".git/HEAD", "");
    t.write(".gitignore", "ignored/\n");
    let text = |s: &str| format!("{}prefix{s}_42\r\n", " ".repeat(512));
    let needle = "ClassFactory";
    let file = t.write("src/a/name.txt", text("CLASSFACTORY"));
    for path in ["src/.hidden/b/x", "src/.hidden/b/y", "src/ignored/z"] {
        t.write(path, text(needle));
    }
    let utf16 = [0xff, 0xfe]
        .into_iter()
        .chain(text(needle).encode_utf16().flat_map(u16::to_le_bytes))
        .collect::<Vec<_>>();
    t.write("src/a/utf16.txt", utf16);
    // Streaming rg can match inside the first complete block even when
    // the file ends in half of a UTF-16 code unit.
    let mut odd = vec![b' '; super::super::shell_grep::CHUNK_BYTES + 1];
    odd[..14].copy_from_slice(b"\xff\xfeCLASSFACTORY");
    for (dst, byte) in odd[8194..]
        .iter_mut()
        .zip("ClassFactory\n".encode_utf16().flat_map(u16::to_le_bytes))
    {
        *dst = byte;
    }
    t.write("src/b/odd.txt", odd);
    let m = WorkspaceManager::new().unwrap();
    let opts = ShellGrepOptions {
        respect_gitignore: true,
        lf_only: true,
        mode: "files_with_matches".into(),
        ..Default::default()
    };
    let search = || {
        let result = shell_grep(&m, &t.0.join("src"), needle, &opts, &RUN).unwrap();
        (
            result.indexed,
            result
                .rows
                .into_iter()
                .map(|row| row.path)
                .collect::<Vec<_>>(),
        )
    };
    let gate = pause_builders(&m);
    let (indexed, cold) = search();
    assert!(!indexed);
    assert_eq!(cold, ["a/utf16.txt", "b/odd.txt"]);
    drop(gate);
    eventually(|| {
        let (indexed, warm) = search();
        indexed && warm == cold
    });
    fs::write(&file, text(needle)).unwrap();
    eventually(|| {
        let (indexed, warm) = search();
        indexed && warm == ["a/name.txt", "a/utf16.txt", "b/odd.txt"]
    });
}

#[test]
fn external_hard_link_writes_do_not_need_local_watch_events() {
    let t = Temp::new();
    let outside = Temp::new();
    let padding = " ".repeat(512);
    let path = t.write("input", format!("{padding}CLASSFACTORY"));
    let alias = outside.0.join("alias");
    fs::hard_link(path, &alias).unwrap();
    let m = WorkspaceManager::new().unwrap();
    eventually(|| grep(&m, &t.0, "ClassFactory").indexed);
    assert_eq!(m.unindexed_text_docs(), 1);
    fs::write(&alias, format!("{padding}ClassFactory")).unwrap();
    assert_eq!(grep(&m, &t.0, "ClassFactory").total_matches, 1);
}

#[test]
fn explicit_edit_to_searchable_rules_path_survives_reconciliation() {
    let t = Temp::new();
    let padding = " ".repeat(512);
    let path = t.write("src/info/exclude", format!("{padding}CLASSFACTORY"));
    let stamp = fs::metadata(&path).unwrap().modified().unwrap();
    let m = WorkspaceManager::new().unwrap();
    eventually(|| grep(&m, &t.0, "ClassFactory").indexed);
    let ws = m.active().pop().unwrap();
    detach_watcher_when_ready(&ws);
    fs::write(&path, format!("{padding}ClassFactory")).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    ws.dirty.lock().unwrap().push(path);
    eventually(|| {
        let result = grep(&m, &t.0, "ClassFactory");
        result.indexed && result.total_matches == 1
    });
}

#[test]
fn lost_watch_events_invalidate_negative_evidence_even_when_the_stamp_is_unchanged() {
    let t = Temp::new();
    t.write(".git/HEAD", "");
    let padding = " ".repeat(512);
    let path = t.write("src/input", format!("{padding}CLASSFACTORY"));
    let stamp = fs::metadata(&path).unwrap().modified().unwrap();
    let m = WorkspaceManager::new().unwrap();
    let src = t.0.join("src");
    eventually(|| grep(&m, &src, "ClassFactory").indexed);
    let ws = m.active().pop().unwrap();
    detach_watcher_when_ready(&ws);
    fs::write(&path, format!("{padding}ClassFactory")).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    // Queue overflow can report only the root, or no path at all.
    let event = Event::new(EventKind::Other).set_flag(notify::event::Flag::Rescan);
    ws.dirty
        .lock()
        .unwrap()
        .event(Ok(event), &ws.root, &ws.external_rules);
    assert!(!grep(&m, &src, "ClassFactory").indexed);
    eventually(|| {
        let r = grep(&m, &src, "ClassFactory");
        if r.indexed {
            assert_eq!(r.total_matches, 1);
        }
        r.indexed
    });
}

#[test]
fn short_searches_remain_complete_during_signature_promotion() {
    let t = Temp::new();
    t.write(".git/HEAD", "");
    let padding = " ".repeat(512);
    t.write("first", format!("{padding}longIdentifier abc"));
    t.write("second", format!("{padding}otherVariable xyz"));
    t.write("small", "abc");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| grep(&m, &t.0, "longIdentifier").indexed);
    let ws = m.active().pop().unwrap();
    // Delayed setup events could otherwise schedule a reconcile on the
    // very workers we're about to pause to observe the intermediate state.
    detach_watcher_when_ready(&ws);
    // Replay a late file notification and a directory-only edit. Both
    // refresh paths must preserve the workspace's current indexing mode.
    ws.dirty.lock().unwrap().push(t.0.join("first"));
    assert_eq!(grep(&m, &t.0, "longIdentifier").total_matches, 1);
    t.write("second", format!("{padding}otherVariable xyz updated"));
    ws.dirty.lock().unwrap().push(t.0.clone());
    assert_eq!(grep(&m, &t.0, "otherVariable").total_matches, 1);
    let deferred = || ws.tree.lock().unwrap().grams.deferred_docs().count();
    assert_eq!(deferred(), 2);
    let gate = pause_builders(&m);
    let short = grep(&m, &t.0, "abc");
    assert!(short.indexed);
    assert_eq!(short.total_matches, 2);
    assert_eq!(deferred(), 2);
    assert_eq!(grep(&m, &t.0, "otherVariable").total_matches, 1);
    // Edits arriving once promotion has begun need full postings even if
    // all of the promotion workers are still paused.
    let third = t.write("third", format!("{padding}addedLater pqr"));
    ws.dirty.lock().unwrap().push(third);
    assert_eq!(grep(&m, &t.0, "pqr").total_matches, 1);
    assert_eq!(deferred(), 2);
    drop(gate);
    eventually(|| deferred() == 0);
    assert_eq!(grep(&m, &t.0, "abc").total_matches, 2);
    assert_eq!(grep(&m, &t.0, "xyz").total_matches, 1);
    assert_eq!(grep(&m, &t.0, "longIdentifier").total_matches, 1);
}

#[test]
fn large_encoded_or_binary_data_never_gets_a_literal_mask() {
    let t = Temp::new();
    let mut data = vec![b'x'; MAX_INDEXED_FILE_BYTES as usize + 2];
    let path = t.0.join("encoded");
    data[..2].copy_from_slice(b"\xff\xfe");
    fs::write(&path, &data).unwrap();
    assert!(matches!(
        document(&path, data.len() as u64, &RUN, false),
        Document::Unindexed
    ));
    data[..2].copy_from_slice(b"ab");
    data[BINARY_PREFIX + 1] = 0;
    fs::write(&path, &data).unwrap();
    assert!(matches!(
        document(&path, data.len() as u64, &RUN, false),
        Document::Unindexed
    ));
}

#[test]
fn directory_events_refresh_leaves_without_full_reconcile() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let a = t.write("src/a.ts", "alpha_token");
    t.write("src/b.ts", "beta_token");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| warm_files(&m, &t.0).is_some());
    let ws = m.active().into_iter().next().unwrap();
    detach_watcher_when_ready(&ws);

    // Simulate a delayed directory-level event (as emitted by macOS FSEvents or
    // Windows ReadDirectoryChangesW) after a leaf file edit.
    fs::write(&a, "gamma_token_updated").unwrap();
    let src_dir = t.0.join("src");
    ws.dirty.lock().unwrap().push(src_dir.clone());
    {
        let guard = ws.ready_guard(&RUN).unwrap();
        assert!(
            guard.is_some(),
            "directory leaf update must stay Ready without full reconcile"
        );
        assert!(guard.unwrap().phase == Phase::Ready);
    }
    let hit = grep(&m, &src_dir, "gamma_token_updated");
    assert!(hit.indexed);
    assert_eq!(hit.total_matches, 1);
    assert_eq!(grep(&m, &src_dir, "alpha_token").total_matches, 0);

    // Explicit file-level dirty event refreshes even when size and mtime are preserved,
    // and removes deleted leaves cleanly.
    let stamp = fs::metadata(&a).unwrap().modified().unwrap();
    fs::write(&a, "omega_token_same_ln").unwrap();
    File::options()
        .write(true)
        .open(&a)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    ws.dirty.lock().unwrap().push(a.clone());
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "omega_token_same_ln").total_matches, 1);

    let extra = t.write("src/new.ts", "new_leaf_token");
    ws.dirty.lock().unwrap().push(extra.clone());
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "new_leaf_token").total_matches, 1);
    fs::remove_file(&extra).unwrap();
    ws.dirty.lock().unwrap().push(extra);
    assert!(ws.ready_guard(&RUN).unwrap().is_some());
    assert_eq!(grep(&m, &src_dir, "new_leaf_token").total_matches, 0);

    // Creating a new subdirectory must still trigger a fail-safe reconcile.
    t.write("src/nested/c.ts", "delta_nested_token");
    ws.dirty.lock().unwrap().push(src_dir);
    {
        let guard = ws.ready_guard(&RUN).unwrap();
        assert!(
            guard.is_none() || ws.state.lock().unwrap().phase == Phase::Reconciling,
            "new subdirectory must trigger reconcile"
        );
    }
    eventually(|| {
        let r = grep(&m, &t.0, "delta_nested_token");
        r.indexed && r.total_matches == 1
    });
}

#[test]
fn replaced_directories_and_root_trigger_reconcile_and_refresh_honors_cancel() {
    let outer = Temp::new();
    let repo = outer.0.join("repo");
    fs::create_dir_all(repo.join(".git/info")).unwrap();
    fs::write(repo.join(".git/info/exclude"), "").unwrap();
    fs::create_dir_all(repo.join("pkg/sub")).unwrap();
    fs::write(repo.join("pkg/sub/old.txt"), "old_subtree_token").unwrap();

    let m = WorkspaceManager::new().unwrap();
    eventually(|| warm_files(&m, &repo).is_some());
    let ws = m.active().into_iter().next().unwrap();

    // Replace `pkg` with another directory containing a same-named `sub` child.
    let replacement = outer.0.join("replacement_pkg");
    fs::create_dir_all(replacement.join("sub")).unwrap();
    fs::write(replacement.join("sub/new.txt"), "new_subtree_token").unwrap();
    let moved_old = outer.0.join("old_pkg");
    fs::rename(repo.join("pkg"), &moved_old).unwrap();
    fs::rename(&replacement, repo.join("pkg")).unwrap();

    // Even if only the parent directory event is delivered, differing file_id must reconcile.
    assert!(
        ws.refresh(&repo.join("pkg"), &RUN).unwrap(),
        "replaced subdirectory with same-named child must require reconcile"
    );
    assert!(
        ws.refresh(&repo, &RUN).unwrap(),
        "parent refresh seeing a replaced child directory must require reconcile"
    );
    ws.dirty.lock().unwrap().reconcile = true;
    eventually(|| {
        let new_hit = grep(&m, &repo, "new_subtree_token");
        let old_hit = grep(&m, &repo, "old_subtree_token");
        new_hit.indexed && new_hit.total_matches == 1 && old_hit.total_matches == 0
    });

    // Cancelling a directory refresh preserves the dirty path for the next caller.
    detach_watcher_when_ready(&ws);
    let many_dir = repo.join("pkg");
    for i in 0..16 {
        fs::write(many_dir.join(format!("extra_{i}.txt")), "cancel_resume_tok").unwrap();
    }
    ws.dirty.lock().unwrap().push(many_dir.clone());
    let canceled = AtomicBool::new(true);
    assert!(ws.ready_guard(&canceled).is_err());
    assert!(
        ws.dirty.lock().unwrap().paths.contains(&many_dir),
        "cancelled refresh must requeue directory for subsequent query"
    );
    eventually(|| {
        let r = grep(&m, &repo, "cancel_resume_tok");
        r.indexed && r.total_matches == 16
    });

    // While a refresh is active, non-blocking warm queries return None immediately.
    ws.state.lock().unwrap().refreshing = true;
    let nonblocking = m
        .warm_candidates_or_start(
            &repo,
            &QueryPlan::FullScan,
            SearchScope::default(),
            |_| true,
            &RUN,
        )
        .unwrap();
    assert!(nonblocking.is_none());
    ws.state.lock().unwrap().refreshing = false;

    // Unrelated folder create/remove events outside ws.root must not force reconcile.
    let mut dirty = Dirty::default();
    let external = Mutex::new(HashSet::from([outer.0.join(".gitignore")]));
    let outside_folder = Event::new(EventKind::Create(notify::event::CreateKind::Folder))
        .add_path(outer.0.join("unrelated_dir"));
    dirty.event(Ok(outside_folder), &ws.root, &external);
    assert!(!dirty.reconcile);

    // Replacing the workspace root itself must fail the root_id check and trigger reconcile.
    let new_root = outer.0.join("repo_replacement");
    fs::create_dir_all(new_root.join(".git/info")).unwrap();
    fs::write(new_root.join(".git/info/exclude"), "").unwrap();
    fs::write(new_root.join("fresh.txt"), "replaced_root_token").unwrap();
    let moved_root = outer.0.join("repo_old");
    let replaced_on_disk = fs::rename(&repo, &moved_root).is_ok();
    if replaced_on_disk {
        fs::rename(&new_root, &repo).unwrap();
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "replaced workspace root must require reconcile and watcher reattach"
        );
        ws.dirty.lock().unwrap().reconcile = true;
        eventually(|| {
            let r = grep(&m, &repo, "replaced_root_token");
            r.indexed && r.total_matches == 1
        });
    } else {
        // On Windows, ReadDirectoryChangesW holds an open handle preventing rename of
        // the watched root while live; simulate root_id divergence directly.
        *ws.root_id.lock().unwrap() = Some((u64::MAX, u64::MAX));
        assert!(
            ws.refresh(&repo, &RUN).unwrap(),
            "mismatched root_id must require reconcile and watcher reattach"
        );
    }
}

#[test]
fn scoped_index_watches_parent_rules_and_expands_for_a_sibling() {
    let t = Temp::new();
    t.write(".git/info/exclude", "exclude.txt\n");
    t.write(".gitignore", "ignored.txt\n");
    t.write("pkg/.gitignore", "nested.txt\n");
    for path in [
        "pkg/src/visible",
        "pkg/src/ignored.txt",
        "pkg/src/exclude.txt",
        "pkg/src/nested.txt",
        "other/sibling",
    ] {
        t.write(path, "scopeMarker");
    }
    let m = WorkspaceManager::new().unwrap();
    let src = t.0.join("pkg/src");
    let hits = |dir: &Path, n| {
        let result = grep(&m, dir, "scopeMarker");
        result.indexed && result.total_matches == n
    };
    eventually(|| hits(&src, 1));
    assert_eq!(m.active()[0].root, src);
    t.write(".gitignore", "");
    eventually(|| hits(&src, 2));
    t.write(".git/info/exclude", "");
    eventually(|| hits(&src, 3));
    t.write("pkg/.gitignore", "");
    eventually(|| hits(&src, 4));
    eventually(|| hits(&t.0.join("other"), 1));
    eventually(|| hits(&t.0, 5));
    assert_eq!(m.active().len(), 1);
    assert_eq!(m.active()[0].root, t.0);
}

#[test]
fn cold_and_indexed_search_apply_the_same_nested_ignore_rules() {
    let t = Temp::new();
    t.write(".git/info/exclude", "excluded\n");
    t.write(".gitignore", "*.log\nignored/\n");
    t.write("nested/.gitignore", "!keep.log\n");
    for file in [
        "nested/keep.log",
        "nested/drop.log",
        "ignored/child",
        "excluded",
        ".git/hidden",
    ] {
        t.write(file, "needle");
    }

    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let cold = grep(&m, &t.0, "needle");
    assert!(!cold.indexed);
    assert_eq!(cold.backend, platform::DIRECTORY_BACKEND);
    assert_eq!(cold.rows.len(), 1);
    assert_eq!(cold.rows[0].path, "nested/keep.log");
    drop(gate);
    eventually(|| {
        let warm = grep(&m, &t.0, "needle");
        if !warm.indexed {
            return false;
        }
        assert_eq!(warm.backend, platform::DIRECTORY_BACKEND);
        assert_eq!(warm.rows.len(), 1);
        assert_eq!(warm.rows[0].path, cold.rows[0].path);
        true
    });
}

#[test]
fn type_filters_keep_git_and_hidden_precedence_after_indexing_and_edits() {
    use crate::fs::tree::RgTypeFilter;
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    t.write(".gitignore", "ignored.ts\n!.included/\n!.visible\n");
    for file in [
        "ignored.ts",
        ".hidden.ts",
        ".hidden/child.ts",
        ".included/a.ts",
        ".visible",
        "ordinary.ts",
        "other.js",
    ] {
        t.write(file, "type_needle");
    }
    let manager = WorkspaceManager::new().unwrap();
    let query = |negate: bool, needle: &str| {
        let opts = ShellGrepOptions {
            rg_types: vec![RgTypeFilter {
                globs: vec!["*.ts".into()],
                negate,
            }],
            require_git: true,
            ..grep_opts(false)
        };
        let result = shell_grep(&manager, &t.0, needle, &opts, &RUN).unwrap();
        (
            result.indexed,
            result
                .rows
                .into_iter()
                .map(|row| row.path)
                .collect::<Vec<_>>(),
        )
    };
    let gate = pause_builders(&manager);
    let (indexed, before) = query(false, "type_needle");
    assert!(!indexed);
    assert_eq!(before, [".hidden.ts", ".included/a.ts", "ordinary.ts"]);
    let (_, excluded) = query(true, "type_needle");
    assert_eq!(excluded, [".visible", "other.js"]);
    drop(gate);
    eventually(|| query(false, "type_needle").0);
    assert_eq!(query(false, "type_needle").1, before);
    assert_eq!(query(true, "type_needle").1, excluded);
    assert_eq!(query(false, "absent_from_all_files"), (true, vec![]));
    t.write(".hidden.ts", "after edit");
    t.write("src/.added.ts", "type_needle");
    eventually(|| {
        let (indexed, paths) = query(false, "type_needle");
        indexed && paths == [".included/a.ts", "ordinary.ts", "src/.added.ts"]
    });
}

#[test]
fn watcher_refreshes_external_creates_edits_renames_and_ignore_rules() {
    let t = Temp::new();
    t.write("sample", "original");
    t.write(".git/info/exclude", "hidden-by-repo\n");
    let m = WorkspaceManager::new().unwrap();
    eventually(|| warm_files(&m, &t.0).is_some());
    let fresh = t.write("fresh", "brand-new");
    eventually(|| grep(&m, &t.0, "brand-new").total_matches == 1);
    fs::write(&fresh, "other-content").unwrap();
    eventually(|| grep(&m, &t.0, "other-content").total_matches == 1);
    fs::rename(&fresh, t.0.join("renamed")).unwrap();
    eventually(|| warm_files(&m, &t.0).is_some_and(|files| files == ["renamed", "sample"]));
    t.write(".gitignore", "renamed\n");
    eventually(|| warm_files(&m, &t.0).is_some_and(|files| !files.iter().any(|f| f == "renamed")));
    t.write(".gitignore", "");
    eventually(|| {
        let r = grep(&m, &t.0, "other-content");
        r.indexed && r.total_matches == 1
    });
    t.write("hidden-by-repo", "secret");
    assert_eq!(grep(&m, &t.0, "secret").total_matches, 0);
    t.write(".git/info/exclude", "");
    eventually(|| {
        let r = grep(&m, &t.0, "secret");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "hidden-by-repo"
    });
}

#[test]
fn nested_repositories_restart_ignore_precedence_and_nonrepos_honor_rules() {
    let t = Temp::new();
    t.write(".git/info/exclude", "repo-excluded\n");
    t.write(".gitignore", "*.log\n!keep.log\n");
    t.write("parent.log", "marker\n");
    t.write("repo-excluded", "marker\n");
    t.write("keep.log", "marker\n");
    t.write(".github/workflows/ci.yml", "marker\n");
    t.write("sub/.gitignore", "!local.log\n");
    t.write("sub/local.log", "marker\n");
    t.write("inner/.git/info/exclude", "inner-skip\n");
    t.write("inner/inner-skip", "marker\n");
    t.write("inner/child.log", "marker\n");
    let m = WorkspaceManager::new().unwrap();
    let opts = grep_opts(true);
    for pass in 0..2 {
        let res = if pass == 0 {
            shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap()
        } else {
            let mut warm = None;
            eventually(|| {
                let candidate = shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap();
                if candidate.indexed {
                    warm = Some(candidate);
                    true
                } else {
                    false
                }
            });
            warm.unwrap()
        };
        let mut paths: Vec<_> = res.rows.iter().map(|r| r.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(
            paths,
            [
                ".github/workflows/ci.yml",
                "inner/child.log",
                "keep.log",
                "sub/local.log",
            ]
        );
        if pass == 0 {
            eventually(|| shell_grep(&m, &t.0, "marker", &opts, &RUN).unwrap().indexed);
        } else {
            assert!(res.indexed);
        }
    }
    let inner_res = shell_grep(&m, &t.0.join("inner"), "marker", &opts, &RUN).unwrap();
    assert_eq!(
        inner_res
            .rows
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["child.log"]
    );
    assert_eq!(m.active().len(), 2);

    let plain = Temp::new();
    plain.write(".gitignore", "*.log\n");
    plain.write("foo.log", "marker\n");
    plain.write("sub/.gitignore", "!keep.log\n");
    plain.write("sub/keep.log", "marker\n");
    let plain_res = shell_grep(&m, &plain.0, "marker", &opts, &RUN).unwrap();
    assert_eq!(
        plain_res
            .rows
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["sub/keep.log"]
    );
}

struct Gate(Arc<(Mutex<bool>, Condvar)>);
impl Drop for Gate {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap() = true;
        self.0.1.notify_all();
    }
}
fn pause_builders(m: &WorkspaceManager) -> Gate {
    let gate = Gate(Default::default());
    let shared = gate.0.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    m.background.pool.spawn_broadcast(move |_| {
        tx.send(()).unwrap();
        drop(
            shared
                .1
                .wait_while(shared.0.lock().unwrap(), |open| !*open)
                .unwrap(),
        );
    });
    for _ in 0..m.background.pool.current_num_threads() {
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    gate
}

#[test]
fn cold_and_reconciling_queries_finish_while_every_builder_is_paused() {
    let t = Temp::new();
    t.write("nested/entry", "first");
    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let cold = grep(&m, &t.0, "first");
    assert!(!cold.indexed);
    assert_eq!(cold.rows[0].path, "nested/entry");
    t.write("nested/next", "hit");
    assert_eq!(grep(&m, &t.0, "hit").total_matches, 1);
    drop(gate);
    eventually(|| grep(&m, &t.0, "hit").indexed);
    let gate = pause_builders(&m);
    let rules = t.write(".gitignore", "next\n");
    let ws = m.active().into_iter().next().unwrap();
    ws.dirty.lock().unwrap().push(rules);
    let cold = grep(&m, &t.0, "hit");
    assert!(!cold.indexed);
    assert_eq!(cold.total_matches, 0);
    drop(gate);
    eventually(|| {
        warm_files(&m, &t.0).is_some_and(|files| !files.iter().any(|f| f == "nested/next"))
    });
}

#[test]
fn lru_and_idle_eviction_release_watchers() {
    let dirs: Vec<_> = (0..9).map(|_| Temp::new()).collect();
    let m = WorkspaceManager::new().unwrap();
    for t in &dirs[..8] {
        m.workspace(&t.0, &QueryPlan::FullScan);
    }
    m.workspace(&dirs[0].0, &QueryPlan::FullScan);
    m.workspace(&dirs[8].0, &QueryPlan::FullScan);
    assert_eq!(m.active().len(), 8);
    assert!(!m.active().iter().any(|w| w.root == dirs[1].0));
    m.cache.lock().unwrap().front_mut().unwrap().0 = Instant::now() - IDLE;
    m.evict_idle();
    assert_eq!(m.active().len(), 7);
}

#[test]
fn replays_events_after_a_file_was_indexed_before_publishing_ready() {
    let t = Temp::new();
    t.write(".git/info/exclude", "");
    let file = t.write("sample", "before");
    let m = WorkspaceManager::new().unwrap();
    let gate = pause_builders(&m);
    let ws = m.workspace(&t.0, &QueryPlan::FullScan);
    let publishing = ws.state.lock().unwrap();
    drop(gate);
    eventually(|| {
        ws.tree
            .lock()
            .unwrap()
            .paths
            .contains_key(&order_key(&file))
    });
    fs::write(&file, "after!").unwrap();
    eventually(|| {
        ws.dirty
            .lock()
            .unwrap()
            .paths
            .iter()
            .any(|p| p.ends_with("sample"))
    });
    drop(publishing);
    eventually(|| grep(&m, &t.0, "after!").indexed);
    assert_eq!(grep(&m, &t.0, "after!").total_matches, 1);
    assert_eq!(grep(&m, &t.0, "before").total_matches, 0);
}

#[test]
fn observes_external_worktree_excludes_and_nonrepo_parent_rules() {
    let t = Temp::new();
    let m = WorkspaceManager::new().unwrap();
    t.write(".gitignore", "*.tmp\n");
    let file = t.write("plain/file.tmp", "found");
    let plain = file.parent().unwrap();
    eventually(|| warm_files(&m, plain).is_some());
    assert_eq!(grep(&m, plain, "found").total_matches, 0);
    t.write(".gitignore", "");
    eventually(|| {
        let r = grep(&m, plain, "found");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "file.tmp"
    });

    let git = Temp::new();
    let exclude = git.write("info/exclude", "outside\n");
    t.write("outer/.git/info/exclude", "");
    t.write(
        "outer/nested/.git",
        format!("gitdir: {}\n", git.0.display()),
    );
    t.write("outer/nested/outside", "found");
    let outer = t.0.join("outer");
    eventually(|| warm_files(&m, &outer).is_some());
    assert_eq!(grep(&m, &outer, "found").total_matches, 0);
    fs::write(exclude, "").unwrap();
    eventually(|| {
        let r = grep(&m, &outer, "found");
        r.indexed && r.total_matches == 1 && r.rows[0].path == "nested/outside"
    });
}
