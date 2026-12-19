mod index;
mod manager;
#[cfg(test)]
mod tests;

use super::check_cancel;
use super::platform::{self, DirEntryInfo};
use super::trigram::{
    BINARY_PREFIX, CandidateSet, Document, LargeMask, MAX_INDEXED_FILE_BYTES, MAX_MASK_FILE_BYTES,
    QueryPlan, TrigramIndex, binary,
};
use anyhow::Result;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use notify::{Event, EventKind};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, atomic::AtomicBool};
use std::time::Duration;

pub use manager::WorkspaceManager;

pub(super) const MAX_WORKSPACES: usize = 8;
pub(super) const IDLE: Duration = Duration::from_secs(15 * 60);

// Keep the original spelling for display. Compare paths component-wise, with
// Windows case folding, including when a deleted path can no longer be resolved.
pub(super) fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(s) = path.to_str() {
        return PathBuf::from(s.to_lowercase());
    }
    path.to_owned()
}

pub(super) fn absolute_node(path: &Path) -> io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    if let Ok(meta) = fs::symlink_metadata(&absolute)
        && !meta.is_symlink()
        && let Ok(real) = fs::canonicalize(&absolute)
    {
        return Ok(real);
    }
    // A deletion or a symlink refers to the directory entry, not its target.
    let mut missing = Vec::new();
    for ancestor in absolute.ancestors() {
        if !missing.is_empty()
            && let Ok(mut real) = fs::canonicalize(ancestor)
        {
            for name in missing.into_iter().rev() {
                real.push(name);
            }
            return Ok(real);
        }
        if let Some(name) = ancestor.file_name() {
            missing.push(name);
        }
    }
    Ok(absolute)
}

pub(in crate::fs) fn workspace_root(path: &Path) -> PathBuf {
    path.ancestors()
        .find(|p| p.join(".git").exists())
        .unwrap_or(path)
        .to_owned()
}

pub(super) fn git_exclude(dir: &Path) -> PathBuf {
    let dot = dir.join(".git");
    let gitdir = if dot.is_file() {
        fs::read_to_string(&dot)
            .ok()
            .and_then(|s| s.trim().strip_prefix("gitdir:").map(|p| dir.join(p.trim())))
            .unwrap_or(dot)
    } else {
        dot
    };
    let common = fs::read_to_string(gitdir.join("commondir"))
        .ok()
        .map(|s| gitdir.join(s.trim()))
        .unwrap_or(gitdir);
    common.join("info").join("exclude")
}

#[derive(Clone, Default)]
pub(in crate::fs) struct Rules(Vec<Arc<Gitignore>>);
impl Rules {
    pub(super) fn inherited(root: &Path) -> Self {
        let mut rules = Self::default();
        if !root.join(".git").exists() {
            let ancestors: Vec<_> = root.ancestors().skip(1).collect();
            for dir in ancestors.into_iter().rev() {
                let file = dir.join(".gitignore");
                if file.is_file() {
                    rules.add(dir, &file);
                }
            }
        }
        rules
    }
    pub(super) fn add(&mut self, dir: &Path, file: &Path) {
        let mut builder = GitignoreBuilder::new(dir);
        #[cfg(windows)]
        let exact = if file.is_absolute() {
            platform::exact_path(file)
        } else {
            None
        };
        #[cfg(windows)]
        builder.add(exact.as_deref().unwrap_or(file)); // Valid patterns still apply if another line is invalid.
        #[cfg(not(windows))]
        builder.add(file); // Valid patterns still apply if another line is invalid.
        if let Ok(rules) = builder.build()
            && !rules.is_empty()
        {
            self.0.push(Arc::new(rules));
        }
    }

    pub(in crate::fs) fn enter(mut self, dir: &Path, git: bool, ignore: bool) -> Self {
        if git {
            self.0.clear();
            self.add(dir, &git_exclude(dir));
        }
        if ignore {
            self.add(dir, &dir.join(".gitignore"));
        }
        self
    }

    pub(in crate::fs) fn decision(&self, path: &Path, dir: bool) -> Option<bool> {
        self.0
            .iter()
            .rev()
            .map(|g| g.matched(path, dir))
            .find(|m| !m.is_none())
            .map(|m| m.is_ignore())
    }

    // Cache visibility after explicit Git inclusions. Type selection belongs
    // to the individual query and can override hidden files, never ancestors.
    fn include_in_index(&self, path: &Path, info: &mut DirEntryInfo) -> bool {
        match self.decision(path, info.traversable()) {
            Some(true) => return false,
            Some(false) => info.is_hidden = false,
            None => info.is_hidden |= info.name.as_encoded_bytes().starts_with(b"."),
        }
        true
    }

    // An explicit search root can be valid even when an ancestor walk would
    // prune it. Let the requested CLI apply its own override and descendant rules.
    pub(in crate::fs) fn for_search(workspace: &Path, root: &Path) -> Result<Self> {
        Self::before(workspace, root)
            .ok_or_else(|| anyhow::anyhow!("Ignored search root requires the original binary"))
    }

    // Load the same chain that walking here from the workspace root would use,
    // including pruning of ignored parents (a child negation cannot revive one).
    pub(super) fn before(root: &Path, path: &Path) -> Option<Self> {
        let mut current = root.to_owned();
        let mut rules = Self::inherited(root);
        for component in path.strip_prefix(root).ok()?.components() {
            rules = rules.enter(
                &current,
                current.join(".git").exists(),
                current.join(".gitignore").is_file(),
            );
            current.push(component);
            if component.as_os_str() == ".git" || rules.decision(&current, true) == Some(true) {
                return None;
            }
        }
        Some(rules)
    }
}

pub(super) type DirEntryList = Vec<(PathBuf, DirEntryInfo)>;

pub(super) struct Directory {
    pub(super) path: PathBuf,
    pub(super) inherited: Rules,
}
impl Directory {
    pub(super) fn entries(
        self,
        gitfile: impl FnOnce(&Path),
    ) -> io::Result<(Rules, DirEntryList, bool, bool)> {
        let infos = platform::scan_dir_entries(&self.path, true)?;
        let custom_ignore = infos
            .iter()
            .any(|e| matches!(e.name.to_str(), Some(".ignore" | ".rgignore" | ".fdignore")));
        let marker = infos.iter().find(|e| e.name == ".git");
        let has_git = marker.is_some();
        if marker.is_some_and(|m| m.searchable()) {
            gitfile(&self.path);
        }
        let rules = self.inherited.enter(
            &self.path,
            has_git,
            infos
                .iter()
                .any(|e| e.name == ".gitignore" && e.searchable()),
        );
        let entries = infos
            .into_iter()
            .filter_map(|mut info| {
                if info.name == ".git" {
                    return None;
                }
                let path = self.path.join(&info.name);
                rules
                    .include_in_index(&path, &mut info)
                    .then_some((path, info))
            })
            .collect();
        Ok((rules, entries, custom_ignore, has_git))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Stamp {
    pub mtime_ns: i128,
    pub size: u64,
    pub(super) id: Option<(u64, u64)>,
    #[cfg(unix)]
    nlink: Option<u64>,
}
impl From<&DirEntryInfo> for Stamp {
    fn from(e: &DirEntryInfo) -> Self {
        Self {
            mtime_ns: e.mtime_ns,
            size: e.logical_size,
            id: e.file_id,
            #[cfg(unix)]
            nlink: e.nlink,
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(in crate::fs) struct SearchScope {
    pub skip_hidden_dirs: bool,
    pub skip_hidden_files: bool,
    pub require_files: bool,
}

#[derive(Clone)]
pub struct SearchEntry {
    pub path: Arc<Path>,
    pub dir: bool,
    pub file: bool,
    pub is_hidden: bool,
    pub stamp: Option<Stamp>,
}
impl SearchEntry {
    pub(super) fn new(path: PathBuf, info: &DirEntryInfo, metadata: bool) -> Self {
        Self {
            path: path.into(),
            dir: info.traversable(),
            file: info.searchable(),
            is_hidden: info.is_hidden,
            stamp: metadata.then(|| info.into()),
        }
    }
}

pub(super) fn document(
    path: &Path,
    size: u64,
    cancel: &AtomicBool,
    defer_postings: bool,
) -> Document {
    let cap = if size > MAX_INDEXED_FILE_BYTES {
        BINARY_PREFIX as u64
    } else {
        MAX_INDEXED_FILE_BYTES + 1
    };
    let mut bytes = Vec::with_capacity(size.min(cap) as usize);
    let Ok(mut file) = platform::open_file(path) else {
        return Document::Unindexed;
    };
    if !platform::single_link(&file) {
        return Document::Unindexed;
    }
    let stamp = || {
        file.metadata()
            .ok()
            .filter(|meta| meta.is_file() && meta.len() == size)
            .and_then(|meta| meta.modified().ok())
    };
    let before = (size > MAX_INDEXED_FILE_BYTES && size < MAX_MASK_FILE_BYTES)
        .then(stamp)
        .flatten();
    if file.by_ref().take(cap).read_to_end(&mut bytes).is_err() {
        return Document::Unindexed;
    }
    let utf16_be = if bytes.starts_with(b"\xff\xfe")
        && !(bytes.len() >= 4 && bytes[2] == 0 && bytes[3] == 0)
    {
        Some(false)
    } else if bytes.starts_with(b"\xfe\xff") {
        Some(true)
    } else {
        None
    };
    if let Some(be) = utf16_be {
        // A streaming search can already have matched decoded text before
        // it encounters a trailing odd byte or a NUL in a later chunk.
        // Raw-byte evidence is unsafe when decoding is ambiguous.
        if size > MAX_INDEXED_FILE_BYTES || !bytes.len().is_multiple_of(2) {
            return Document::Unindexed;
        }
        let mut decoded = Vec::new();
        return match super::shell_grep::decode_utf16_lossy(
            &bytes[2..],
            be,
            &mut None,
            &mut decoded,
            true,
        ) {
            Some(_) => Document::from_bytes(&decoded, defer_postings),
            None => Document::Unindexed,
        };
    }
    if size > MAX_INDEXED_FILE_BYTES && !binary(&bytes) {
        if let Some(stamp) = before
            && let Some(mask) = LargeMask::build(&bytes, &mut file, size, cancel)
            && let Ok(meta) = file.metadata()
            && meta.len() == size
            && meta.modified().ok() == Some(stamp)
        {
            return Document::Large(mask);
        }
        Document::Unindexed
    } else {
        Document::from_bytes(&bytes, defer_postings)
    }
}

pub(super) struct Record {
    pub(super) entry: SearchEntry,
    pub(super) seen: bool,
}
pub(super) type PathKey = (usize, PathBuf);
pub(super) fn order_key(path: &Path) -> PathKey {
    (path.components().count(), path_key(path))
}

#[derive(Default)]
pub(super) struct Tree {
    pub(super) paths: BTreeMap<PathKey, u32>,
    pub(super) records: HashMap<u32, Record>,
    pub(super) grams: TrigramIndex,
    pub(super) next_id: u32,
}
impl Tree {
    pub(super) fn put(&mut self, key: PathKey, entry: SearchEntry, content: Option<Document>) {
        let id = *self.paths.entry(key).or_insert_with(|| {
            let id = self.next_id;
            self.next_id = self
                .next_id
                .checked_add(1)
                .expect("workspace document ID space exhausted");
            id
        });
        if let Some(doc) = content {
            self.grams.add_doc(id, doc);
        } else {
            self.grams.remove_doc(id);
        }
        self.records.insert(id, Record { entry, seen: true });
    }
    pub(super) fn remove(&mut self, key: &PathKey) -> Option<SearchEntry> {
        let id = self.paths.remove(key)?;
        let record = self.records.remove(&id).unwrap();
        self.grams.remove_doc(id);
        Some(record.entry)
    }

    fn is_hidden_under<'a>(
        &self,
        search: &Path,
        entry: &'a SearchEntry,
        scope: SearchScope,
        hidden_cache: &mut HashMap<&'a std::ffi::OsStr, bool>,
    ) -> Result<bool> {
        if scope.skip_hidden_files && entry.is_hidden {
            return Ok(true);
        }
        if !scope.skip_hidden_dirs {
            return Ok(false);
        }
        let Ok(rel) = entry.path.strip_prefix(search) else {
            return Ok(false);
        };
        // Most Unix source paths have no dot in a directory component.
        #[cfg(unix)]
        if rel
            .parent()
            .is_none_or(|p| !p.as_os_str().as_encoded_bytes().contains(&b'.'))
        {
            return Ok(false);
        }
        // Cache visibility *including* ancestors, scoped to this search root.
        // Siblings then need only one borrowed key, even on Windows where a
        // directory can be hidden independently of its name.
        let parents = rel
            .ancestors()
            .skip(1)
            .take_while(|p| !p.as_os_str().is_empty())
            .filter(|p| {
                cfg!(windows)
                    || p.file_name()
                        .is_some_and(|n| n.as_encoded_bytes().starts_with(b"."))
            });
        let mut visited = 0;
        let mut hidden = false;
        for ancestor in parents.clone() {
            if let Some(&known) = hidden_cache.get(ancestor.as_os_str()) {
                hidden = known;
                break;
            }
            visited += 1;
            let full = search.join(ancestor);
            hidden = if let Some(&id) = self.paths.get(&order_key(&full)) {
                self.records[&id].entry.is_hidden
            } else {
                platform::entry_info(&full)?.is_hidden
            };
            if hidden {
                break;
            }
        }
        for ancestor in parents.take(visited) {
            hidden_cache.insert(ancestor.as_os_str(), hidden);
        }
        Ok(hidden)
    }

    pub(super) fn select(
        &self,
        search: &Path,
        plan: &QueryPlan,
        scope: SearchScope,
        filter: &impl Fn(&SearchEntry) -> bool,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<SearchEntry>>> {
        let mut out = Vec::new();
        let base = path_key(search);
        let mut hidden_cache = HashMap::new();
        let candidates = self.grams.query_candidates(plan);
        let pruned = matches!(candidates, CandidateSet::Docs(_));
        if let CandidateSet::Docs(ids) = candidates {
            for id in ids {
                check_cancel(cancel)?;
                let e = &self.records[&id].entry;
                if (e.path.starts_with(search)
                    || cfg!(windows) && path_key(&e.path).starts_with(&base))
                    && filter(e)
                    && !self.is_hidden_under(search, e, scope, &mut hidden_cache)?
                {
                    out.push(e.clone());
                }
            }
            if !scope.require_files || !out.is_empty() {
                return Ok(Some(out));
            }
        }
        // For a filtered search with no trigram hits, finding one eligible
        // filename proves "no match" without reopening any file. Otherwise
        // leave the empty-search diagnostic to the normal walk and CLI.
        let max_depth = self.paths.last_key_value().map_or(0, |((d, _), _)| *d);
        for depth in base.components().count() + 1..=max_depth {
            for ((d, path), id) in self.paths.range((depth, base.clone())..) {
                if *d != depth || !path.starts_with(&base) {
                    break;
                }
                check_cancel(cancel)?;
                let e = &self.records[id].entry;
                if !self.grams.is_binary(*id)
                    && filter(e)
                    && !self.is_hidden_under(search, e, scope, &mut hidden_cache)?
                {
                    if pruned {
                        return Ok(Some(out));
                    }
                    out.push(e.clone());
                }
            }
        }
        Ok((!scope.require_files || !out.is_empty()).then_some(out))
    }
}

#[derive(Default)]
pub(super) struct Dirty {
    pub(super) paths: HashSet<PathBuf>,
    pub(super) reconcile: bool,
    pub(super) lost_events: bool,
}
pub(super) fn rules_changed(path: &Path) -> bool {
    path.file_name().is_some_and(|n| {
        matches!(
            n.to_str(),
            Some(".gitignore" | ".git" | ".ignore" | ".rgignore" | ".fdignore")
        )
    }) || path.ends_with(".git/info")
        || path.ends_with("info/exclude")
}
impl Dirty {
    pub(super) fn push(&mut self, path: PathBuf) {
        if rules_changed(&path) {
            self.reconcile = true;
        }
        // A rules path can itself be searchable (e.g. src/info/exclude).
        // Keep explicit edits even when the rescan sees an unchanged stamp.
        if !path.components().any(|c| c.as_os_str() == ".git") {
            self.paths.insert(path);
        }
    }
    pub(super) fn event(
        &mut self,
        event: notify::Result<Event>,
        root: &Path,
        external: &Mutex<HashSet<PathBuf>>,
    ) {
        match event {
            // An overflow can report a directory or no paths at all. The
            // entries it names are not an exhaustive list of changed files.
            Err(_) => self.lost_events = true,
            Ok(e) if e.need_rescan() => self.lost_events = true,
            Ok(e) if matches!(e.kind, EventKind::Other | EventKind::Any) => {
                self.reconcile = true;
                for path in e.paths {
                    if path.starts_with(root) {
                        self.push(path);
                    }
                }
            }
            Ok(e)
                if !matches!(e.kind, EventKind::Access(_))
                    || matches!(
                        e.kind,
                        EventKind::Access(notify::event::AccessKind::Close(
                            notify::event::AccessMode::Write
                        ))
                    ) =>
            {
                for path in e.paths {
                    if path.starts_with(root) {
                        self.push(path);
                    } else if external
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|file| file.starts_with(&path))
                    {
                        self.reconcile = true;
                    }
                }
            }
            _ => {}
        }
    }
}
