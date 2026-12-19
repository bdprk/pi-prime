use super::super::trigram::{QueryPlan, TrigramIndex};
use super::super::{
    env_threads, index_pool_threads, logical_cpus, pool_sized, search_pool_threads,
};
use anyhow::Result;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::{
    Arc, Condvar, Mutex,
    atomic::{AtomicBool, AtomicUsize},
};
use std::time::Instant;

use super::index::*;
use super::*;

pub struct WorkspaceManager {
    pub(super) cache: Mutex<VecDeque<(Instant, Arc<WorkspaceIndex>)>>,
    pub(super) background: Arc<Background>,
    pub(super) trigram_bytes: Arc<AtomicUsize>,
    pub search_pool: rayon::ThreadPool,
}

impl WorkspaceManager {
    pub fn new() -> Result<Self> {
        let cpus = logical_cpus();
        let over = env_threads();
        Ok(Self {
            cache: Default::default(),
            trigram_bytes: Default::default(),
            background: Arc::new(Background {
                pool: pool_sized("fs-index", index_pool_threads(cpus, over))?,
                active: Mutex::new(0),
                idle: Condvar::new(),
            }),
            search_pool: pool_sized("fs-search", search_pool_threads(cpus, over))?,
        })
    }

    pub fn evict_idle(&self) {
        let mut cache = self.cache.lock().unwrap();
        while cache
            .front()
            .is_some_and(|(time, _)| time.elapsed() >= IDLE)
        {
            cache.pop_front().unwrap().1.retire();
        }
    }

    pub(super) fn workspace(&self, dir: &Path, plan: &QueryPlan) -> Arc<WorkspaceIndex> {
        let repository = workspace_root(dir);
        self.evict_idle();
        let mut cache = self.cache.lock().unwrap();
        // A subtree search should not walk, watch and read unrelated siblings.
        // Expand once to repository coverage if a later request needs it.
        let mut root = dir.to_owned();
        if let Some(pos) = cache.iter().position(|(_, ws)| ws.repository == repository) {
            let ws = cache.remove(pos).unwrap().1;
            if dir.starts_with(&ws.root) {
                cache.push_back((Instant::now(), ws.clone()));
                return ws;
            }
            ws.retire();
            root = repository.clone();
        }
        if cache.len() == MAX_WORKSPACES {
            cache.pop_front().unwrap().1.retire();
        }
        let ws = Arc::new(WorkspaceIndex {
            shell_fallback_dirs: Default::default(),
            git_dirs: Default::default(),
            root_id: Default::default(),
            repository,
            root,
            dirty: Default::default(),
            state: Mutex::new(State {
                phase: Phase::Warming,
                retry_at: None,
                refreshing: false,
            }),
            tree: Mutex::new(Tree {
                grams: TrigramIndex::sharing(self.trigram_bytes.clone()),
                ..Default::default()
            }),
            watcher: Default::default(),
            extra_dirs: Default::default(),
            external_rules: Default::default(),
            watch_failed: AtomicBool::new(false),
            stopped: false.into(),
            defer_postings: plan.prefers_signatures().into(),
            background: self.background.clone(),
        });
        ws.start();
        cache.push_back((Instant::now(), ws.clone()));
        ws
    }

    /// Return trigram-pruned candidates if the workspace is already warm; otherwise
    /// kick off background indexing and return `None` so callers can use fused streaming scans.
    pub fn warm_candidates_or_start(
        &self,
        search: &Path,
        plan: &QueryPlan,
        scope: SearchScope,
        filter: impl Fn(&SearchEntry) -> bool,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<SearchEntry>>> {
        let ws = self.workspace(search, plan);
        let Some(_guard) = ws.ready_guard(cancel)? else {
            return Ok(None);
        };
        anyhow::ensure!(
            !ws.shell_fallback_dirs
                .lock()
                .unwrap()
                .iter()
                .any(|p| p.starts_with(search) || search.starts_with(p)),
            "Workspace requires shell traversal"
        );
        let tree = ws.tree.lock().unwrap();
        ws.promote_if_needed(plan, &tree);
        // A subtree omitted by the workspace walk has no postings. Recheck
        // its own traversal rules instead of claiming a definitive empty result.
        if search != ws.root && !tree.paths.contains_key(&order_key(search)) {
            return Ok(None);
        }
        tree.select(search, plan, scope, &filter, cancel)
    }

    /// Opportunistically query an already-warm workspace without starting new background indexing.
    pub fn warm_candidates(
        &self,
        search: &Path,
        plan: &QueryPlan,
        scope: SearchScope,
        filter: impl Fn(&SearchEntry) -> bool,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<SearchEntry>>> {
        let ws = {
            let cache = self.cache.lock().unwrap();
            cache
                .iter()
                .rev()
                .find(|(_, ws)| ws.root == search && ws.repository == search)
                .map(|(_, ws)| ws.clone())
        };
        let Some(ws) = ws else {
            return Ok(None);
        };
        let Some(_guard) = ws.ready_guard(cancel)? else {
            return Ok(None);
        };
        if ws
            .shell_fallback_dirs
            .lock()
            .unwrap()
            .iter()
            .any(|p| p.starts_with(search) || search.starts_with(p))
        {
            return Ok(None);
        }
        let tree = ws.tree.lock().unwrap();
        ws.promote_if_needed(plan, &tree);
        tree.select(search, plan, scope, &filter, cancel)
    }

    #[cfg(test)]
    pub(super) fn active(&self) -> Vec<Arc<WorkspaceIndex>> {
        self.evict_idle();
        self.cache
            .lock()
            .unwrap()
            .iter()
            .map(|(_, ws)| ws.clone())
            .collect()
    }

    #[cfg(test)]
    pub(in crate::fs) fn unindexed_text_docs(&self) -> usize {
        self.active()
            .iter()
            .map(|ws| ws.tree.lock().unwrap().grams.unindexed_doc_count())
            .sum()
    }
}

impl Drop for WorkspaceManager {
    fn drop(&mut self) {
        for (_, ws) in self.cache.get_mut().unwrap().drain(..) {
            ws.retire();
        }
        drop(
            self.background
                .idle
                .wait_while(self.background.active.lock().unwrap(), |active| {
                    *active != 0
                })
                .unwrap(),
        );
    }
}
