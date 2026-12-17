use super::super::spill::SpillSink;
use super::super::workspace::Rules;
use anyhow::Result;
use std::cmp::{Ordering, Reverse};
use std::collections::{BTreeMap, BinaryHeap};
use std::path::{Path, PathBuf};

use super::types::*;

#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum SortKey {
    Order,
    Text(Vec<u8>),
    Number(i128),
}
pub(super) struct Ranked {
    pub(super) key: SortKey,
    pub(super) order: Vec<usize>,
    pub(super) descending: bool,
    pub(super) non_unicode: bool,
    pub(super) entry: TreeQueryEntry,
}
impl Ranked {
    pub(super) fn cmp_parts(
        key: &SortKey,
        order: &[usize],
        descending: bool,
        other: &Self,
    ) -> Ordering {
        let cmp = key.cmp(&other.key);
        (if descending { cmp.reverse() } else { cmp }).then_with(|| order.cmp(&other.order))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        Self::cmp_parts(&self.key, &self.order, self.descending, other)
    }
}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl Eq for Ranked {}
pub(super) enum Rows {
    All(Vec<Ranked>),
    Top(BinaryHeap<Ranked>),
    Bottom(BinaryHeap<Reverse<Ranked>>),
}
impl Rows {
    pub(super) fn len(&self) -> usize {
        match self {
            Self::All(v) => v.len(),
            Self::Top(h) => h.len(),
            Self::Bottom(h) => h.len(),
        }
    }

    pub(super) fn would_reject(
        &self,
        cap: usize,
        key: &SortKey,
        order: &[usize],
        descending: bool,
    ) -> bool {
        match self {
            Self::Top(h) => {
                h.len() == cap
                    && h.peek()
                        .is_some_and(|last| Ranked::cmp_parts(key, order, descending, last).is_ge())
            }
            Self::Bottom(h) => {
                h.len() == cap
                    && h.peek().is_some_and(|Reverse(first)| {
                        Ranked::cmp_parts(key, order, descending, first).is_le()
                    })
            }
            Self::All(_) => false,
        }
    }
    pub(super) fn push(&mut self, row: Ranked, cap: usize, ordered: bool) {
        if let Self::All(v) = self {
            if v.len() < cap {
                v.push(row);
                return;
            }
            if !ordered {
                return;
            }
            // Only pay for a heap if a full listing actually exceeds its safety cap.
            *self = Self::Top(std::mem::take(v).into());
        }
        match self {
            Self::Top(h) => {
                if h.len() < cap {
                    h.push(row);
                } else if h.peek().is_some_and(|last| row < *last) {
                    *h.peek_mut().unwrap() = row;
                }
            }
            Self::Bottom(h) => {
                if h.len() < cap {
                    h.push(Reverse(row));
                } else if h.peek().is_some_and(|Reverse(first)| row > *first) {
                    *h.peek_mut().unwrap() = Reverse(row);
                }
            }
            Self::All(_) => {}
        }
    }
    pub(super) fn into_vec(self) -> Vec<Ranked> {
        match self {
            Self::All(v) => v,
            Self::Top(h) => h.into_vec(),
            Self::Bottom(h) => h.into_vec().into_iter().map(|Reverse(r)| r).collect(),
        }
    }
}
impl Default for Rows {
    fn default() -> Self {
        Self::All(Vec::new())
    }
}
#[derive(Default)]
pub(super) struct Accumulator {
    pub(super) count: u64,
    pub(super) stats: MeasureStats,
    pub(super) groups: BTreeMap<String, GroupRow>,
    pub(super) rows: Rows,
    pub(super) spill_buf: Vec<u8>,
    pub(super) sink: Option<SpillSink>,
}
#[cfg(windows)]
pub(super) fn record_group_ext_utf16(
    groups: &mut BTreeMap<String, GroupRow>,
    name_utf16: &[u16],
    size: u64,
) {
    let ext_slice = name_utf16
        .iter()
        .rposition(|&u| u == 46)
        .filter(|&i| i + 1 < name_utf16.len())
        .map(|i| &name_utf16[i..]);
    let Some(ext_units) = ext_slice else {
        if let Some(row) = groups.get_mut("") {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                String::new(),
                GroupRow {
                    key: String::new(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    };
    if ext_units.len() <= 32 && ext_units.iter().all(|&u| u < 128) {
        let mut lower_buf = [0u8; 32];
        let mut raw_buf = [0u8; 32];
        for (i, &u) in ext_units.iter().enumerate() {
            let b = u as u8;
            raw_buf[i] = b;
            lower_buf[i] = b.to_ascii_lowercase();
        }
        // All bytes are validated ASCII (< 128).
        let lower = unsafe { std::str::from_utf8_unchecked(&lower_buf[..ext_units.len()]) };
        let raw = unsafe { std::str::from_utf8_unchecked(&raw_buf[..ext_units.len()]) };
        if let Some(row) = groups.get_mut(lower) {
            row.count += 1;
            row.total_size += size;
        } else {
            groups.insert(
                lower.to_owned(),
                GroupRow {
                    key: raw.to_owned(),
                    count: 1,
                    total_size: size,
                },
            );
        }
        return;
    }
    let raw = String::from_utf16_lossy(ext_units);
    let lower = raw.to_lowercase();
    let row = groups.entry(lower).or_insert_with(|| GroupRow {
        key: raw,
        ..Default::default()
    });
    row.count += 1;
    row.total_size += size;
}
#[cfg(windows)]
pub(super) struct MatchedRaw {
    pub rel_path: String,
    pub name: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub attributes: u32,
    pub size: u64,
    pub allocated_bytes: u64,
    pub mtime_ns: i128,
    pub mtime_ms: i64,
    pub non_unicode: bool,
}

#[cfg(windows)]
pub(super) fn decode_utf16_into(units: &[u16], buf: &mut String) -> bool {
    buf.clear();
    if units.iter().all(|&u| u < 128) {
        buf.reserve(units.len());
        // SAFETY: every code unit is < 128 (valid single-byte ASCII/UTF-8).
        let vec = unsafe { buf.as_mut_vec() };
        for &u in units {
            vec.push(u as u8);
        }
        return false;
    }
    let mut non_unicode = false;
    for r in char::decode_utf16(units.iter().copied()) {
        match r {
            Ok(c) => buf.push(c),
            Err(_) => {
                non_unicode = true;
                buf.push(char::REPLACEMENT_CHARACTER);
            }
        }
    }
    non_unicode
}

pub(super) struct Directory {
    pub(super) rel: PathBuf,
    pub(super) depth: usize,
    pub(super) order: Vec<usize>,
    pub(super) rules: Option<Rules>,
}

pub(in crate::fs) fn normalized(path: &Path) -> Result<std::borrow::Cow<'_, str>> {
    let s = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("Non-Unicode path"))?;
    Ok(if cfg!(windows) && s.contains('\\') {
        s.replace('\\', "/").into()
    } else {
        s.into()
    })
}

pub(super) fn early_stop_limit_for(opts: &TreeQueryOptions, sort_by: &str) -> Option<usize> {
    if !opts.early_stop
        || opts.mode != "entries"
        || opts.powershell_order
        || opts.directory_order
        || opts.sort_directory_names
        || opts.sort_by != sort_by
        || opts.tail.is_some()
    {
        return None;
    }
    let limit = opts.limit.filter(|&n| n > 0)?;
    let k = opts.skip.checked_add(limit)?;
    if opts.max_collect.is_some_and(|mc| mc < k) {
        return None;
    }
    Some(k)
}
