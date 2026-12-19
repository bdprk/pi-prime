use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, Hasher};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use regex_syntax::hir::{Class, Hir, HirKind};

pub const MAX_INDEXED_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_TRIGRAM_MEMORY_BYTES: usize = 192 * 1024 * 1024;
pub const BINARY_PREFIX: usize = 8192;

pub fn binary(bytes: &[u8]) -> bool {
    memchr::memchr(0, &bytes[..bytes.len().min(BINARY_PREFIX)]).is_some()
}

fn key(bytes: &[u8]) -> u32 {
    (u32::from(bytes[0].to_ascii_lowercase()) << 16)
        | (u32::from(bytes[1].to_ascii_lowercase()) << 8)
        | u32::from(bytes[2].to_ascii_lowercase())
}

fn trigrams(bytes: &[u8]) -> Box<[u32]> {
    if bytes.len() < 256 {
        let mut grams = bytes.windows(3).map(key).collect::<Vec<_>>();
        grams.sort_unstable();
        grams.dedup();
        return grams.into_boxed_slice();
    }
    // Postings require distinct keys, not sorted keys. Roll the folded
    // trigram one byte at a time and reset only touched membership words.
    thread_local! { static SEEN: RefCell<Vec<u64>> = RefCell::new(vec![0; 1 << 18]); }
    SEEN.with_borrow_mut(|seen| {
        let mut grams = Vec::with_capacity((bytes.len() / 3).min(4096));
        let mut k = key(bytes) >> 8;
        for b in &bytes[2..] {
            k = ((k & 0xffff) << 8) | u32::from(b.to_ascii_lowercase());
            let word = &mut seen[(k >> 6) as usize];
            let bit = 1 << (k & 63);
            if *word & bit == 0 {
                *word |= bit;
                grams.push(k);
            }
        }
        for k in &grams {
            seen[(*k >> 6) as usize] = 0;
        }
        grams.into_boxed_slice()
    })
}

// Preserve source fallback on toolchains predating AtomicUsize::try_update.
#[allow(deprecated)]
fn reserve(counter: &AtomicUsize, cost: usize, limit: usize) -> bool {
    counter
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
            used.checked_add(cost).filter(|&next| next <= limit)
        })
        .is_ok()
}

// Five-byte windows can only rule out an exact literal. The real matcher checks
// all positives. Cap in-flight and resident masks together at 8 MiB.
pub(super) const MAX_MASK_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MASK_BITS: usize = 20;
const MASK_BYTES: usize = (1 << MASK_BITS) / 8;
const MASK_SLOTS: usize = 64;
static LIVE_MASKS: AtomicUsize = AtomicUsize::new(0);

pub struct LargeMask {
    words: Box<[u64]>,
    charged: Option<Arc<AtomicUsize>>,
}

impl Drop for LargeMask {
    fn drop(&mut self) {
        if let Some(counter) = &self.charged {
            counter.fetch_sub(MASK_BYTES, Ordering::Relaxed);
        }
        LIVE_MASKS.fetch_sub(1, Ordering::Relaxed);
    }
}

impl LargeMask {
    fn key(win: &[u8]) -> usize {
        let n = u32::from_le_bytes(win[..4].try_into().unwrap()) as u64 | ((win[4] as u64) << 32);
        (n.wrapping_mul(0x9E3779B97F4A7C15) >> (64 - MASK_BITS)) as usize
    }

    pub(super) fn build(
        prefix: &[u8],
        mut tail: impl std::io::Read,
        size: u64,
        cancel: &AtomicBool,
    ) -> Option<Self> {
        if prefix.len() < 4
            || size >= MAX_MASK_FILE_BYTES
            || prefix.len() as u64 > size
            || cancel.load(Ordering::Relaxed)
            || !reserve(&LIVE_MASKS, 1, MASK_SLOTS)
        {
            return None;
        }
        let mut mask = Self {
            words: vec![0; MASK_BYTES / 8].into_boxed_slice(),
            charged: None,
        };
        let mut add = |bytes: &[u8]| {
            for w in bytes.windows(5) {
                let i = Self::key(w);
                mask.words[i / 64] |= 1 << (i % 64);
            }
        };
        add(prefix);
        let mut n = prefix.len() as u64;
        let mut buffer = vec![0; 64 * 1024 + 4];
        buffer[..4].copy_from_slice(&prefix[prefix.len() - 4..]);
        loop {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            let len = tail.read(&mut buffer[4..]).ok()?;
            if len == 0 {
                break;
            }
            n += len as u64;
            if n > size || memchr::memchr(0, &buffer[4..4 + len]).is_some() {
                return None;
            }
            add(&buffer[..4 + len]);
            // Keep the four bytes that can form a window across the next read.
            buffer.copy_within(len..len + 4, 0);
        }
        (n == size).then_some(mask)
    }

    fn allows(&self, text: &str) -> bool {
        text.as_bytes().windows(5).all(|w| {
            let i = Self::key(w);
            self.words[i / 64] & (1 << (i % 64)) != 0
        })
    }
}

// A second, case-sensitive sieve for identifier fragments. Trigrams such as
// "get" and "ser" are poor evidence that a file contains "getUserName".
// Sample every overlapping eight-byte window *within* a run, not just whole
// tokens: substring matches need not start or end at a token boundary.
fn identifier_grams(bytes: &[u8]) -> impl Iterator<Item = u64> {
    const SEPARATOR: [u8; 256] = {
        let mut table = [0; 256];
        let mut i = 0;
        while i < table.len() {
            let b = i as u8;
            table[i] = (!b.is_ascii_alphanumeric() && b != b'_') as u8;
            i += 1;
        }
        table
    };
    // One bit for each byte in the last window; seed with separators so
    // that no window can pass before we've consumed eight bytes.
    let mut separators = u8::MAX;
    bytes.iter().enumerate().filter_map(move |(i, &b)| {
        separators = (separators << 1) | SEPARATOR[b as usize];
        if separators != 0 {
            return None;
        }
        let word = u64::from_le_bytes(bytes[i - 7..=i].try_into().unwrap());
        Some(word.wrapping_mul(0x9E3779B97F4A7C15))
    })
}

#[derive(Default)]
pub struct IdentifierMask {
    words: Box<[u64]>,
    // Only present until the full postings replace a deferred slot.
    folded: Box<[u64]>,
}

impl IdentifierMask {
    fn build(bytes: &[u8]) -> Self {
        // One bit per four source bytes. Small files are cheap to verify and
        // seldom have enough distinct grams to produce false positives.
        if bytes.len() < 256 {
            return Self::default();
        }
        let mut words = vec![0; bytes.len().div_ceil(256)];
        for gram in identifier_grams(bytes) {
            let bit = Self::bit(gram, words.len());
            words[bit / 64] |= 1 << (bit % 64);
        }
        Self {
            words: words.into_boxed_slice(),
            folded: Box::default(),
        }
    }

    fn bit(gram: u64, words: usize) -> usize {
        // Multiply-high maps into a variable-sized array without division.
        (((gram >> 32) * (words * 64) as u64) >> 32) as usize
    }

    fn bytes(&self) -> usize {
        std::mem::size_of_val(self.words.as_ref()) + std::mem::size_of_val(self.folded.as_ref())
    }

    // Blocked Bloom filter for the interval before promotion. A short or
    // case-insensitive query would otherwise open every deferred file.
    // All four bits are in one word, so each probe costs a single load.
    fn folded_probe(key: u32, len: usize) -> (usize, u64) {
        let hash = u64::from(key).wrapping_mul(0x9E3779B97F4A7C15);
        let word = (((hash >> 32) * len as u64) >> 32) as usize;
        let h = hash ^ (hash >> 32);
        let bits = (1 << (h & 63))
            | (1 << ((h >> 6) & 63))
            | (1 << ((h >> 12) & 63))
            | (1 << ((h >> 18) & 63));
        (word, bits)
    }

    fn defer(&mut self, keys: &[u32]) {
        // Eight bits per distinct folded trigram. Reuse the same keys as
        // the inverted index, including punctuation and non-ASCII bytes.
        let mut words = vec![0; keys.len().div_ceil(8)];
        for &key in keys {
            let (word, bits) = Self::folded_probe(key, words.len());
            words[word] |= bits;
        }
        self.folded = words.into_boxed_slice();
    }

    fn allows(&self, probes: &[u64], required: &[u32]) -> bool {
        if !probes.is_empty() {
            return self.words.is_empty()
                || probes.iter().all(|&gram| {
                    let bit = Self::bit(gram, self.words.len());
                    self.words[bit / 64] & (1 << (bit % 64)) != 0
                });
        }
        self.folded.is_empty()
            || required.iter().all(|&key| {
                let (word, bits) = Self::folded_probe(key, self.folded.len());
                self.folded[word] & bits == bits
            })
    }
}

// All real keys fit in 24 bits. This extra posting covers documents
// with signatures but no trigram postings yet. It participates in every
// query. Missing masks cannot exclude a document.
const DEFERRED: u32 = 1 << 24;

pub enum Document {
    Large(LargeMask),
    Binary,
    Unindexed,
    Indexed(Box<[u32]>, IdentifierMask),
}

impl Document {
    pub fn from_bytes(bytes: &[u8], defer_postings: bool) -> Self {
        if binary(bytes) {
            Self::Binary
        } else if bytes.len() as u64 > MAX_INDEXED_FILE_BYTES {
            Self::Unindexed
        } else {
            let mut mask = IdentifierMask::build(bytes);
            let grams = trigrams(bytes);
            let grams = if defer_postings && !mask.words.is_empty() {
                mask.defer(&grams);
                Box::from([DEFERRED])
            } else {
                grams
            };
            Self::Indexed(grams, mask)
        }
    }
}

#[cfg(test)]
impl<T: AsRef<[u8]>> From<T> for Document {
    fn from(bytes: T) -> Self {
        Self::from_bytes(bytes.as_ref(), false)
    }
}

#[derive(Debug, PartialEq)]
pub enum TrigramExpr {
    All(Vec<Self>),
    Any(Vec<Self>),
    Trigram(u32),
    Unknown,
}

#[derive(Debug, PartialEq)]
pub enum QueryPlan {
    FullScan,
    Narrow(TrigramExpr, Option<RequiredLiteral>),
}

#[derive(Debug, PartialEq)]
pub struct RequiredLiteral {
    text: String,
    probes: Vec<u64>,
}

impl QueryPlan {
    pub(super) fn prefers_signatures(&self) -> bool {
        // A single occupied bit is weak evidence. Require several distinct
        // probes before deferring the more expensive inverted index.
        matches!(self, Self::Narrow(_, Some(lit)) if lit.probes.len() >= 4)
    }
}

use TrigramExpr::*;

// Probe only mandatory keys. In particular a term inside an alternation
// cannot rule out a file on behalf of the other branches. Bound the work
// per document even when a query has a very large expression tree.
const MAX_PROBES: usize = 32;

fn required_trigrams(expr: &TrigramExpr) -> Vec<u32> {
    let terms = match expr {
        All(terms) => terms.as_slice(),
        other => std::slice::from_ref(other),
    };
    terms
        .iter()
        .filter_map(|term| match term {
            Trigram(key) => Some(*key),
            _ => None,
        })
        .take(MAX_PROBES)
        .collect()
}

fn combine(mut parts: Vec<TrigramExpr>, all: bool) -> TrigramExpr {
    if all {
        parts.retain(|x| *x != Unknown);
    } else if parts.contains(&Unknown) {
        return Unknown;
    }
    match parts.len() {
        0 => Unknown,
        1 => parts.pop().unwrap(),
        _ if all => All(parts),
        _ => Any(parts),
    }
}

fn literal_expr(bytes: &[u8]) -> TrigramExpr {
    combine(trigrams(bytes).iter().copied().map(Trigram).collect(), true)
}

// A case-folded HIR class can represent one ASCII byte in the index. Keep
// Unicode folds such as K/K and S/ſ unknown unless the HIR requires them.
fn ascii_class(class: &Class) -> Option<u8> {
    let mut byte = None;
    let mut range = |start: u32, end: u32| {
        if start != end || end > 127 {
            return None;
        }
        let folded = (start as u8).to_ascii_lowercase();
        if byte.is_some_and(|b| b != folded) {
            return None;
        }
        byte = Some(folded);
        Some(())
    };
    match class {
        Class::Unicode(c) => {
            for r in c.iter() {
                range(r.start() as u32, r.end() as u32)?;
            }
        }
        Class::Bytes(c) => {
            for r in c.iter() {
                range(r.start().into(), r.end().into())?;
            }
        }
    }
    byte
}

fn expression(hir: &Hir) -> TrigramExpr {
    match hir.kind() {
        HirKind::Literal(lit) => literal_expr(&lit.0),
        HirKind::Concat(children) => {
            let mut terms = Vec::new();
            let mut run = Vec::new();
            for child in children {
                match child.kind() {
                    HirKind::Literal(lit) => run.extend_from_slice(&lit.0),
                    HirKind::Look(_) | HirKind::Empty => {}
                    HirKind::Class(c) if ascii_class(c).is_some() => {
                        run.push(ascii_class(c).unwrap())
                    }
                    _ => {
                        if run.len() >= 3 {
                            terms.push(literal_expr(&run));
                        }
                        run.clear();
                        terms.push(expression(child));
                    }
                }
            }
            if run.len() >= 3 {
                terms.push(literal_expr(&run));
            }
            combine(terms, true)
        }
        HirKind::Alternation(children) => combine(children.iter().map(expression).collect(), false),
        HirKind::Capture(c) => expression(&c.sub),
        HirKind::Repetition(r) if r.min >= 1 => expression(&r.sub),
        _ => Unknown,
    }
}

// Only a literal required by every match can reject a document. In
// particular, don't use a branch of an alternation, a folded character
// class, or the pattern's spelling (e.g. an unescaped dot) as byte evidence.
fn required_literal(hir: &Hir) -> Option<&[u8]> {
    match hir.kind() {
        HirKind::Literal(lit) => Some(&lit.0),
        HirKind::Concat(parts) => parts
            .iter()
            .filter_map(required_literal)
            .max_by_key(|s| s.len()),
        HirKind::Capture(c) => required_literal(&c.sub),
        HirKind::Repetition(r) if r.min > 0 => required_literal(&r.sub),
        _ => None,
    }
}

fn mask_literal(bytes: &[u8]) -> Option<RequiredLiteral> {
    if bytes.len() < 5 || !bytes.iter().all(|&b| b.is_ascii_graphic() || b == b' ') {
        return None;
    }
    let mut probes: Vec<_> = identifier_grams(bytes).take(MAX_PROBES).collect();
    probes.sort_unstable();
    probes.dedup();
    Some(RequiredLiteral {
        text: String::from_utf8(bytes.to_vec()).unwrap(),
        probes,
    })
}

pub fn plan_query(pattern: &str, literal: bool, ignore_case: bool) -> QueryPlan {
    let (expr, exact) = if literal && !ignore_case {
        (
            literal_expr(pattern.as_bytes()),
            mask_literal(pattern.as_bytes()),
        )
    } else {
        let escaped;
        let source = if literal {
            escaped = regex_syntax::escape(pattern);
            &escaped
        } else {
            pattern
        };
        let Ok(hir) = regex_syntax::ParserBuilder::new()
            .utf8(false)
            .case_insensitive(ignore_case)
            .build()
            .parse(source)
        else {
            return QueryPlan::FullScan;
        };
        (
            expression(&hir),
            required_literal(&hir).and_then(mask_literal),
        )
    };
    if expr == Unknown {
        QueryPlan::FullScan
    } else {
        QueryPlan::Narrow(expr, exact)
    }
}

#[derive(Debug, PartialEq)]
pub enum CandidateSet {
    All,
    Docs(Vec<u32>),
}

// Fast deterministic hasher for 24-bit trigram keys and u32 doc IDs (zero deps).
#[derive(Default, Clone, Copy)]
struct U32Hasher(u64);
impl Hasher for U32Hasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h = h.wrapping_mul(0x100000001b3) ^ u64::from(b);
        }
        self.0 = h;
    }
    #[inline]
    fn write_u32(&mut self, i: u32) {
        // HashMap uses the low bits for the bucket and high bits for its
        // control byte. Zero-extending a 32-bit mix defeats the latter.
        self.0 = u64::from(i)
            .wrapping_mul(0x9E3779B97F4A7C15)
            .rotate_left(32);
    }
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

#[derive(Default, Clone, Copy)]
struct BuildU32Hasher;
impl BuildHasher for BuildU32Hasher {
    type Hasher = U32Hasher;
    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        U32Hasher(0)
    }
}

const INLINE_BYTES: usize = 15;
const COMPACT_MIN_DEAD: usize = 256;

#[inline]
fn buckets_for_cap(cap: usize) -> usize {
    if cap == 0 {
        0
    } else if cap <= 3 {
        4
    } else if cap <= 7 {
        8
    } else {
        (cap.saturating_mul(8) / 7).next_power_of_two()
    }
}

#[inline]
fn table_bytes<K, V>(buckets: usize) -> usize {
    if buckets == 0 {
        return 0;
    }
    // Hashbrown allocates `buckets` slots of `(K, V)` plus one control byte per
    // bucket and a 16-byte SIMD control suffix.
    buckets
        .saturating_mul(std::mem::size_of::<(K, V)>() + 1)
        .saturating_add(16)
}

#[inline]
fn vec_growth_bytes<T>(len: usize, cap: usize, add: usize) -> usize {
    let need = len.saturating_add(add);
    if need <= cap {
        return 0;
    }
    let next = cap.saturating_mul(2).max(need).max(4);
    next.saturating_sub(cap)
        .saturating_mul(std::mem::size_of::<T>())
}

#[inline]
fn varint_len(mut v: u32) -> usize {
    let mut n = 1;
    while v >= 0x80 {
        v >>= 7;
        n += 1;
    }
    n
}

#[inline]
fn write_varint(mut v: u32, buf: &mut [u8; 5]) -> usize {
    let mut n = 0;
    while v >= 0x80 {
        buf[n] = (v as u8) | 0x80;
        v >>= 7;
        n += 1;
    }
    buf[n] = v as u8;
    n + 1
}

enum PostingData {
    Inline { len: u8, buf: [u8; INLINE_BYTES] },
    Heap(Vec<u8>),
}

struct Posting {
    count: u32,
    last_slot: u32,
    data: PostingData,
}

impl Default for Posting {
    fn default() -> Self {
        Self {
            count: 0,
            last_slot: 0,
            data: PostingData::Inline {
                len: 0,
                buf: [0; INLINE_BYTES],
            },
        }
    }
}

impl Posting {
    #[inline]
    fn as_slice(&self) -> &[u8] {
        match &self.data {
            PostingData::Inline { len, buf } => &buf[..usize::from(*len)],
            PostingData::Heap(v) => v.as_slice(),
        }
    }

    #[inline]
    fn heap_bytes(&self) -> usize {
        match &self.data {
            PostingData::Inline { .. } => 0,
            PostingData::Heap(v) => v.capacity(),
        }
    }

    #[inline]
    fn push_growth(&self, slot: u32) -> usize {
        let delta = if self.count == 0 {
            slot
        } else {
            debug_assert!(slot > self.last_slot);
            slot - self.last_slot
        };
        let add = varint_len(delta);
        match &self.data {
            PostingData::Inline { len, .. } => {
                let need = usize::from(*len) + add;
                if need <= INLINE_BYTES {
                    0
                } else {
                    need.max(32)
                }
            }
            PostingData::Heap(v) => {
                let need = v.len() + add;
                if need <= v.capacity() {
                    0
                } else {
                    let target = v.capacity().saturating_mul(2).max(need);
                    target - v.capacity()
                }
            }
        }
    }

    #[inline]
    fn push_slot(&mut self, slot: u32) -> usize {
        let before = self.heap_bytes();
        let delta = if self.count == 0 {
            slot
        } else {
            debug_assert!(slot > self.last_slot);
            slot - self.last_slot
        };
        // Common grams usually append a single-byte delta to a long list.
        if delta < 128
            && let PostingData::Heap(v) = &mut self.data
        {
            v.push(delta as u8);
            self.last_slot = slot;
            self.count += 1;
            return v.capacity() - before;
        }
        let mut tmp = [0u8; 5];
        let n = write_varint(delta, &mut tmp);
        match &mut self.data {
            PostingData::Inline { len, buf } => {
                let cur = usize::from(*len);
                if cur + n <= INLINE_BYTES {
                    buf[cur..cur + n].copy_from_slice(&tmp[..n]);
                    *len = (cur + n) as u8;
                } else {
                    let cap = (cur + n).max(32);
                    let mut v = Vec::with_capacity(cap);
                    v.extend_from_slice(&buf[..cur]);
                    v.extend_from_slice(&tmp[..n]);
                    self.data = PostingData::Heap(v);
                }
            }
            PostingData::Heap(v) => {
                let need = v.len() + n;
                if need > v.capacity() {
                    let target = v.capacity().saturating_mul(2).max(need);
                    v.reserve_exact(target - v.len());
                }
                v.extend_from_slice(&tmp[..n]);
            }
        }
        self.last_slot = slot;
        self.count += 1;
        self.heap_bytes() - before
    }

    #[inline]
    fn iter(&self) -> DeltaIter<'_> {
        DeltaIter {
            bytes: self.as_slice(),
            pos: 0,
            prev: 0,
            first: true,
        }
    }

    fn shrink_heap(&mut self) {
        if let PostingData::Heap(v) = &mut self.data {
            if v.len() <= INLINE_BYTES {
                let mut buf = [0u8; INLINE_BYTES];
                buf[..v.len()].copy_from_slice(v);
                let len = v.len() as u8;
                self.data = PostingData::Inline { len, buf };
            } else {
                v.shrink_to_fit();
            }
        }
    }
}

struct DeltaIter<'a> {
    bytes: &'a [u8],
    pos: usize,
    prev: u32,
    first: bool,
}

impl Iterator for DeltaIter<'_> {
    type Item = u32;

    #[inline]
    fn next(&mut self) -> Option<u32> {
        if self.pos >= self.bytes.len() {
            return None;
        }
        let b0 = self.bytes[self.pos];
        self.pos += 1;
        let val = if b0 < 0x80 {
            u32::from(b0)
        } else {
            let mut v = u32::from(b0 & 0x7f);
            let mut shift = 7u32;
            loop {
                let b = self.bytes[self.pos];
                self.pos += 1;
                v |= u32::from(b & 0x7f) << shift;
                if b < 0x80 {
                    break;
                }
                shift += 7;
            }
            v
        };
        let slot = if self.first {
            self.first = false;
            val
        } else {
            self.prev + val
        };
        self.prev = slot;
        Some(slot)
    }
}

// This column is optional. Keep its storage separate from the posting
// slots so a large workspace can free the entire column under pressure.
#[derive(Default)]
struct IdentifierMasks {
    by_slot: Vec<IdentifierMask>,
    heap: usize,
    disabled: bool,
}

impl IdentifierMasks {
    fn bytes(&self) -> usize {
        self.heap + self.by_slot.capacity() * std::mem::size_of::<IdentifierMask>()
    }

    fn insert(
        &mut self,
        slot: usize,
        mask: IdentifierMask,
        shared: &AtomicUsize,
        budget: usize,
    ) -> usize {
        // Limit this workspace's optional filters, including the temporary
        // folded ones, to a quarter of the shared posting budget.
        const LIMIT: usize = MAX_TRIGRAM_MEMORY_BYTES / 4;
        if self.disabled || mask.bytes() == 0 {
            return 0;
        }
        let slots = &mut self.by_slot;
        let extra = slot + 1 - slots.len();
        let cost =
            mask.bytes() + vec_growth_bytes::<IdentifierMask>(slots.len(), slots.capacity(), extra);
        if self.bytes() + cost > LIMIT || !reserve(shared, cost, budget) {
            self.disabled = true;
            return 0;
        }
        self.heap += mask.bytes();
        self.by_slot.resize_with(slot + 1, IdentifierMask::default);
        self.by_slot[slot] = mask;
        cost
    }

    fn remove(&mut self, slot: usize) -> usize {
        let Some(mask) = self.by_slot.get_mut(slot) else {
            return 0;
        };
        let released = std::mem::take(mask).bytes();
        self.heap -= released;
        released
    }

    fn compact(&mut self, remap: &[u32]) {
        let mut old = 0;
        self.by_slot.retain(|_| {
            let live = remap[old] != u32::MAX;
            old += 1;
            live
        });
        self.by_slot.shrink_to_fit();
    }
}

pub struct TrigramIndex {
    postings: HashMap<u32, Posting, BuildU32Hasher>,
    ext_to_slot: HashMap<u32, u32, BuildU32Hasher>,
    slot_to_ext: Vec<u32>,
    slot_grams: Vec<u32>,
    identifiers: IdentifierMasks,
    slot_live: Vec<u64>,
    postings_buckets: usize,
    ext_buckets: usize,
    postings_heap_bytes: usize,
    live_postings: usize,
    dead_postings: usize,
    live_docs: usize,
    dead_slots: usize,
    unindexed_text_docs: HashSet<u32>,
    binary_docs: HashSet<u32>,
    masks: HashMap<u32, LargeMask>,
    bytes: usize,
    budget: usize,
    shared_bytes: Arc<AtomicUsize>,
}

impl Default for TrigramIndex {
    fn default() -> Self {
        Self {
            postings: HashMap::with_hasher(BuildU32Hasher),
            ext_to_slot: HashMap::with_hasher(BuildU32Hasher),
            slot_to_ext: Vec::new(),
            slot_grams: Vec::new(),
            identifiers: IdentifierMasks::default(),
            slot_live: Vec::new(),
            postings_buckets: 0,
            ext_buckets: 0,
            postings_heap_bytes: 0,
            live_postings: 0,
            dead_postings: 0,
            live_docs: 0,
            dead_slots: 0,
            unindexed_text_docs: Default::default(),
            binary_docs: Default::default(),
            masks: Default::default(),
            bytes: 0,
            budget: MAX_TRIGRAM_MEMORY_BYTES,
            shared_bytes: Default::default(),
        }
    }
}

impl TrigramIndex {
    pub fn sharing(shared: Arc<AtomicUsize>) -> Self {
        let mut index = Self::default();
        index.shared_bytes = shared;
        index
    }

    #[cfg(test)]
    pub(in crate::fs) fn unindexed_doc_count(&self) -> usize {
        self.unindexed_text_docs.len()
    }

    #[inline]
    fn is_live(&self, slot: u32) -> bool {
        let idx = slot as usize;
        (self.slot_live[idx >> 6] >> (idx & 63)) & 1 != 0
    }

    #[inline]
    fn set_live(&mut self, slot: u32, live: bool) {
        let idx = slot as usize;
        let word = idx >> 6;
        if word >= self.slot_live.len() {
            self.slot_live.resize(word + 1, 0);
        }
        let bit = 1u64 << (idx & 63);
        if live {
            self.slot_live[word] |= bit;
        } else {
            self.slot_live[word] &= !bit;
        }
    }

    #[inline]
    fn accounted_bytes(&self) -> usize {
        table_bytes::<u32, Posting>(self.postings_buckets)
            .saturating_add(self.postings_heap_bytes)
            .saturating_add(table_bytes::<u32, u32>(self.ext_buckets))
            .saturating_add(self.slot_to_ext.capacity() * std::mem::size_of::<u32>())
            .saturating_add(self.slot_grams.capacity() * std::mem::size_of::<u32>())
            .saturating_add(self.identifiers.bytes())
            .saturating_add(self.slot_live.capacity() * std::mem::size_of::<u64>())
    }

    fn addition_cost(&self, slot: u32, grams: &[u32]) -> usize {
        let mut cost =
            vec_growth_bytes::<u32>(self.slot_to_ext.len(), self.slot_to_ext.capacity(), 1)
                .saturating_add(vec_growth_bytes::<u32>(
                    self.slot_grams.len(),
                    self.slot_grams.capacity(),
                    1,
                ));
        let need_words = (slot as usize >> 6) + 1;
        if need_words > self.slot_live.len() {
            cost = cost.saturating_add(vec_growth_bytes::<u64>(
                self.slot_live.len(),
                self.slot_live.capacity(),
                need_words - self.slot_live.len(),
            ));
        }
        let ext_need = self.ext_to_slot.len() + 1;
        if ext_need > self.ext_to_slot.capacity() {
            // Tombstones shrink `capacity()` without shrinking the bucket array; reserve the
            // worst-case next power-of-two growth so shared_bytes never exceeds budget.
            let next_buckets = self
                .ext_buckets
                .saturating_mul(2)
                .max(buckets_for_cap(ext_need));
            cost = cost.saturating_add(
                table_bytes::<u32, u32>(next_buckets)
                    .saturating_sub(table_bytes::<u32, u32>(self.ext_buckets)),
            );
        }
        let mut new_trigrams = 0usize;
        for g in grams {
            if let Some(p) = self.postings.get(g) {
                cost = cost.saturating_add(p.push_growth(slot));
            } else {
                new_trigrams += 1;
            }
            if self.bytes.saturating_add(cost) > self.budget {
                break;
            }
        }
        let postings_need = self.postings.len().saturating_add(new_trigrams);
        if postings_need > self.postings.capacity() {
            let next_buckets = self
                .postings_buckets
                .saturating_mul(2)
                .max(buckets_for_cap(postings_need));
            cost = cost.saturating_add(
                table_bytes::<u32, Posting>(next_buckets)
                    .saturating_sub(table_bytes::<u32, Posting>(self.postings_buckets)),
            );
        }
        cost
    }

    fn compact(&mut self) {
        if self.dead_slots == 0 {
            return;
        }
        let old_bytes = self.bytes;
        if self.live_docs == 0 {
            // Replace containers so all bucket arrays and slot buffers return to zero capacity.
            self.postings = HashMap::with_hasher(BuildU32Hasher);
            self.ext_to_slot = HashMap::with_hasher(BuildU32Hasher);
            self.slot_to_ext = Vec::new();
            self.slot_grams = Vec::new();
            self.identifiers = IdentifierMasks::default();
            self.slot_live = Vec::new();
            self.postings_buckets = 0;
            self.ext_buckets = 0;
            self.postings_heap_bytes = 0;
            self.live_postings = 0;
            self.dead_postings = 0;
            self.dead_slots = 0;
            self.bytes = 0;
            self.shared_bytes.fetch_sub(old_bytes, Ordering::Relaxed);
            return;
        }

        let old_len = self.slot_to_ext.len();
        let mut remap = vec![u32::MAX; old_len];
        let mut new_slot_to_ext = Vec::with_capacity(self.live_docs);
        let mut new_slot_grams = Vec::with_capacity(self.live_docs);
        let mut new_ext_to_slot = HashMap::with_capacity_and_hasher(self.live_docs, BuildU32Hasher);
        for (old_slot, slot_remap) in remap.iter_mut().enumerate().take(old_len) {
            if self.is_live(old_slot as u32) {
                let new_slot = new_slot_to_ext.len() as u32;
                let ext = self.slot_to_ext[old_slot];
                *slot_remap = new_slot;
                new_slot_to_ext.push(ext);
                new_slot_grams.push(self.slot_grams[old_slot]);
                new_ext_to_slot.insert(ext, new_slot);
            }
        }
        let mut new_slot_live = vec![!0u64; self.live_docs.div_ceil(64)];
        let rem = self.live_docs & 63;
        if rem != 0 {
            *new_slot_live.last_mut().unwrap() = (1u64 << rem) - 1;
        }
        self.slot_to_ext = new_slot_to_ext;
        self.slot_grams = new_slot_grams;
        self.identifiers.compact(&remap);
        self.ext_to_slot = new_ext_to_slot;
        self.ext_buckets = buckets_for_cap(self.ext_to_slot.capacity());
        self.slot_live = new_slot_live;
        self.dead_slots = 0;
        self.dead_postings = 0;

        let mut heap_total = 0usize;
        self.postings.retain(|_, posting| {
            let mut fresh = Posting::default();
            for old_slot in posting.iter() {
                let mapped = remap[old_slot as usize];
                if mapped != u32::MAX {
                    fresh.push_slot(mapped);
                }
            }
            if fresh.count == 0 {
                return false;
            }
            fresh.shrink_heap();
            heap_total += fresh.heap_bytes();
            *posting = fresh;
            true
        });
        self.postings.shrink_to_fit();
        self.postings_buckets = buckets_for_cap(self.postings.capacity());
        self.postings_heap_bytes = heap_total;

        let new_bytes = self.accounted_bytes();
        self.bytes = new_bytes;
        if old_bytes >= new_bytes {
            self.shared_bytes
                .fetch_sub(old_bytes - new_bytes, Ordering::Relaxed);
        } else {
            self.shared_bytes
                .fetch_add(new_bytes - old_bytes, Ordering::Relaxed);
        }
        #[cfg(debug_assertions)]
        debug_assert_eq!(
            self.postings_heap_bytes,
            self.postings
                .values()
                .map(Posting::heap_bytes)
                .sum::<usize>()
        );
    }

    // The parallel builder can compute the fingerprint before taking the tree
    // lock. Write-through callers can also pass bytes directly.
    pub fn add_doc(&mut self, id: u32, doc: impl Into<Document>) {
        self.remove_doc(id);
        let (grams, identifiers) = match doc.into() {
            Document::Indexed(grams, mask) => (grams, mask),
            Document::Binary => {
                self.binary_docs.insert(id);
                return;
            }
            Document::Large(mut mask) => {
                self.unindexed_text_docs.insert(id);
                if reserve(&self.shared_bytes, MASK_BYTES, self.budget) {
                    mask.charged = Some(self.shared_bytes.clone());
                    self.masks.insert(id, mask);
                }
                return;
            }
            Document::Unindexed => {
                self.unindexed_text_docs.insert(id);
                return;
            }
        };
        if grams.is_empty() {
            return;
        }
        // Compact before allocating if the slot space nears u32::MAX or if at least 25% of
        // total posting entries are dead and budget is exhausted (amortized O(1) work per posting).
        if self.slot_to_ext.len() >= (u32::MAX as usize - 1) && self.dead_slots > 0 {
            self.compact();
        }
        let mut slot =
            u32::try_from(self.slot_to_ext.len()).expect("trigram document slot space exhausted");
        let mut cost = self.addition_cost(slot, &grams);
        let total_postings = self.live_postings.saturating_add(self.dead_postings);
        if self.dead_postings > 0
            && self.dead_postings.saturating_mul(4) >= total_postings
            && self
                .shared_bytes
                .load(Ordering::Relaxed)
                .saturating_add(cost)
                > self.budget
        {
            self.compact();
            slot = u32::try_from(self.slot_to_ext.len())
                .expect("trigram document slot space exhausted");
            cost = self.addition_cost(slot, &grams);
        }
        if !reserve(&self.shared_bytes, cost, self.budget) {
            let released = self.identifiers.bytes();
            if released > 0 {
                self.identifiers = IdentifierMasks {
                    disabled: true,
                    ..Default::default()
                };
                self.bytes -= released;
                self.shared_bytes.fetch_sub(released, Ordering::Relaxed);
                // addition_cost stops as soon as a document cannot fit. That
                // lower bound is not a reservation after freeing the column.
                cost = self.addition_cost(slot, &grams);
            }
            if released == 0 || !reserve(&self.shared_bytes, cost, self.budget) {
                self.unindexed_text_docs.insert(id);
                return;
            }
        }
        let old_bytes = self.bytes;
        cost +=
            self.identifiers
                .insert(slot as usize, identifiers, &self.shared_bytes, self.budget);
        self.slot_to_ext.push(id);
        self.slot_grams.push(grams.len() as u32);
        self.set_live(slot, true);
        self.ext_to_slot.insert(id, slot);
        self.ext_buckets = self
            .ext_buckets
            .max(buckets_for_cap(self.ext_to_slot.capacity()));
        self.live_docs += 1;
        self.live_postings += grams.len();

        for &g in &grams {
            self.postings_heap_bytes += self.postings.entry(g).or_default().push_slot(slot);
        }
        self.postings_buckets = self
            .postings_buckets
            .max(buckets_for_cap(self.postings.capacity()));
        let new_bytes = self.accounted_bytes();
        let reserved_total = old_bytes.saturating_add(cost);
        self.bytes = new_bytes;
        if new_bytes > reserved_total {
            self.shared_bytes
                .fetch_add(new_bytes - reserved_total, Ordering::Relaxed);
        } else if reserved_total > new_bytes {
            self.shared_bytes
                .fetch_sub(reserved_total - new_bytes, Ordering::Relaxed);
        }
    }

    pub fn remove_doc(&mut self, id: u32) {
        self.unindexed_text_docs.remove(&id);
        self.masks.remove(&id);
        self.binary_docs.remove(&id);
        let Some(slot) = self.ext_to_slot.remove(&id) else {
            return;
        };
        let gram_count = self.slot_grams[slot as usize] as usize;
        let released = self.identifiers.remove(slot as usize);
        if released > 0 {
            self.bytes -= released;
            self.shared_bytes.fetch_sub(released, Ordering::Relaxed);
        }
        self.set_live(slot, false);
        self.live_docs -= 1;
        self.dead_slots += 1;
        self.live_postings -= gram_count;
        self.dead_postings += gram_count;
        let total_postings = self.live_postings.saturating_add(self.dead_postings);
        if self.live_docs == 0
            || (self.dead_slots >= COMPACT_MIN_DEAD
                && (self.dead_postings.saturating_mul(4) >= total_postings
                    || self.dead_slots.saturating_mul(4) >= self.slot_to_ext.len()))
        {
            self.compact();
        }
    }

    fn estimate(&self, expr: &TrigramExpr) -> usize {
        match expr {
            Trigram(k) => self.postings.get(k).map_or(0, |p| p.count as usize),
            All(terms) => terms.iter().map(|e| self.estimate(e)).min().unwrap_or(0),
            Any(terms) => terms
                .iter()
                .map(|e| self.estimate(e))
                .fold(0, usize::saturating_add),
            Unknown => usize::MAX,
        }
    }

    fn evaluate_slots(&self, expr: &TrigramExpr) -> Vec<u32> {
        match expr {
            Trigram(k) => match self.postings.get(k) {
                Some(p) if self.dead_slots == 0 => {
                    let mut out = Vec::with_capacity(p.count as usize);
                    out.extend(p.iter());
                    out
                }
                Some(p) => p.iter().filter(|&s| self.is_live(s)).collect(),
                None => Vec::new(),
            },
            All(terms) => {
                let mut order: Vec<_> = terms.iter().collect();
                order.sort_unstable_by_key(|e| self.estimate(e));
                let mut slots = self.evaluate_slots(order[0]);
                for term in &order[1..] {
                    if slots.is_empty() {
                        break;
                    }
                    if let Trigram(k) = term {
                        if let Some(p) = self.postings.get(k) {
                            intersect_iter(&mut slots, p.iter());
                        } else {
                            slots.clear();
                            break;
                        }
                    } else {
                        intersect(&mut slots, &self.evaluate_slots(term));
                    }
                }
                slots
            }
            Any(terms) => terms
                .iter()
                .map(|e| self.evaluate_slots(e))
                .reduce(|a, b| union(&a, &b))
                .unwrap_or_default(),
            Unknown => unreachable!("unknown terms are simplified before evaluation"),
        }
    }

    fn deferred_slots(&self) -> impl Iterator<Item = u32> + '_ {
        self.postings
            .get(&DEFERRED)
            .into_iter()
            .flat_map(Posting::iter)
            .filter(|&slot| self.is_live(slot))
    }

    pub(super) fn signatures_full(&self) -> bool {
        self.identifiers.disabled
    }

    pub(super) fn deferred_docs(&self) -> impl Iterator<Item = u32> + '_ {
        self.deferred_slots().map(|s| self.slot_to_ext[s as usize])
    }

    pub fn query_candidates(&self, plan: &QueryPlan) -> CandidateSet {
        match plan {
            QueryPlan::FullScan => CandidateSet::All,
            QueryPlan::Narrow(expr, pattern) => {
                let probes = pattern
                    .as_ref()
                    .map_or(&[][..], |lit| lit.probes.as_slice());
                let required = if probes.is_empty() && self.postings.contains_key(&DEFERRED) {
                    required_trigrams(expr)
                } else {
                    Vec::new()
                };
                let mut docs: Vec<u32> = self
                    .evaluate_slots(expr)
                    .into_iter()
                    .chain(self.deferred_slots())
                    .filter(|&s| {
                        self.identifiers
                            .by_slot
                            .get(s as usize)
                            .is_none_or(|mask| mask.allows(probes, &required))
                    })
                    .map(|s| self.slot_to_ext[s as usize])
                    .collect();
                docs.sort_unstable();
                if self.unindexed_text_docs.is_empty() {
                    return CandidateSet::Docs(docs);
                }
                let mut fallback: Vec<_> = self
                    .unindexed_text_docs
                    .iter()
                    .copied()
                    .filter(|id| {
                        pattern
                            .as_ref()
                            .is_none_or(|k| self.masks.get(id).is_none_or(|m| m.allows(&k.text)))
                    })
                    .collect();
                fallback.sort_unstable();
                CandidateSet::Docs(union(&docs, &fallback))
            }
        }
    }

    pub fn is_binary(&self, id: u32) -> bool {
        self.binary_docs.contains(&id)
    }
}

impl Drop for TrigramIndex {
    fn drop(&mut self) {
        self.shared_bytes.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

fn intersect_iter(left: &mut Vec<u32>, mut right: DeltaIter<'_>) {
    if left.is_empty() {
        return;
    }
    let max_left = *left.last().unwrap();
    let mut cur = right.next();
    left.retain(|&id| {
        while let Some(r) = cur {
            if r < id {
                cur = right.next();
                continue;
            }
            if r > max_left {
                cur = None;
            }
            break;
        }
        cur == Some(id)
    });
}

fn intersect(left: &mut Vec<u32>, right: &[u32]) {
    let mut i = 0;
    left.retain(|&id| {
        while i < right.len() && right[i] < id {
            i += 1;
        }
        right.get(i) == Some(&id)
    });
}

fn union(left: &[u32], right: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(left.len() + right.len());
    let (mut a, mut b) = (0, 0);
    while a < left.len() && b < right.len() {
        let next = left[a].min(right[b]);
        out.push(next);
        a += usize::from(left[a] == next);
        b += usize::from(right[b] == next);
    }
    out.extend_from_slice(&left[a..]);
    out.extend_from_slice(&right[b..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_filter_stops_on_cancel_or_late_binary_data() {
        let cancel = AtomicBool::new(false);
        struct CancelAfterRead<'a>(&'a AtomicBool);
        impl std::io::Read for CancelAfterRead<'_> {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                assert!(!self.0.swap(true, Ordering::Relaxed));
                out[0] = b'a';
                Ok(1)
            }
        }
        assert!(LargeMask::build(b"head", &b"rest\0"[..], 9, &cancel).is_none());
        assert!(LargeMask::build(b"head", CancelAfterRead(&cancel), 6, &cancel).is_none());
        assert!(cancel.load(Ordering::Relaxed));
    }

    #[test]
    fn large_filter_guards_boundaries_budget_and_fallback() {
        let mut bytes = vec![b'!'; MAX_INDEXED_FILE_BYTES as usize + 165];
        let needle = "token_42";
        for (pos, token) in [
            (BINARY_PREFIX - 3, "across_prefix"),
            (BINARY_PREFIX + 65536 - 2, "across_chunk"),
            (bytes.len() - needle.len(), needle),
        ] {
            bytes[pos..pos + token.len()].copy_from_slice(token.as_bytes());
        }
        let (p, tail) = bytes.split_at(BINARY_PREFIX);
        let cancel = AtomicBool::new(false);
        let build = || LargeMask::build(p, tail, bytes.len() as u64, &cancel).unwrap();
        let mask = build();
        for pos in [
            BINARY_PREFIX - 4,
            BINARY_PREFIX + 65536 - 4,
            bytes.len() - 16,
        ] {
            assert!(mask.allows(std::str::from_utf8(&bytes[pos..pos + 16]).unwrap()));
        }
        assert!(!mask.allows("zz_never_present"));
        assert!(
            LargeMask::build(p, &tail[..tail.len() - 1], bytes.len() as u64, &cancel).is_none()
        );
        assert!(LargeMask::build(p, tail, (bytes.len() - 1) as u64, &cancel).is_none());
        let shared = Arc::new(AtomicUsize::new(0));
        let mut index = TrigramIndex::sharing(shared.clone());
        let docs = |i: &TrigramIndex, q: &str, literal, fold| {
            i.query_candidates(&plan_query(q, literal, fold))
        };
        index.add_doc(2, Document::Large(mask));
        assert_eq!(shared.load(Ordering::Relaxed), MASK_BYTES);
        assert_eq!(
            docs(&index, needle, true, false),
            CandidateSet::Docs(vec![2])
        );
        assert_eq!(
            docs(&index, "zz_never_present", true, false),
            CandidateSet::Docs(vec![])
        );
        assert_eq!(
            docs(&index, "TOKEN_42", true, true),
            CandidateSet::Docs(vec![2])
        );
        for bypass in ["abcd", "不存在", "line\nbreak"] {
            assert_ne!(
                docs(&index, bypass, true, false),
                CandidateSet::Docs(vec![])
            );
        }
        assert_eq!(
            docs(&index, "zz_never_present$", false, false),
            CandidateSet::Docs(vec![])
        );
        assert_eq!(
            docs(&index, "token.[0-9]+", false, false),
            CandidateSet::Docs(vec![2])
        );
        index.remove_doc(2);
        assert_eq!(shared.load(Ordering::Relaxed), 0);
        index.budget = MASK_BYTES - 1;
        index.add_doc(2, Document::Large(build()));
        assert_eq!(shared.load(Ordering::Relaxed), 0);
        assert_eq!(
            docs(&index, "zz_never_present", true, false),
            CandidateSet::Docs(vec![2])
        );
        index.budget = MASK_BYTES;
        index.add_doc(2, Document::Large(build()));
        assert_eq!(shared.load(Ordering::Relaxed), MASK_BYTES);
        index.add_doc(2, Document::Unindexed);
        assert_eq!(
            docs(&index, "zz_never_present", true, false),
            CandidateSet::Docs(vec![2])
        );
        assert_eq!(shared.load(Ordering::Relaxed), 0);
        index.add_doc(3, Document::Large(build()));
        drop(index);
        assert_eq!(shared.load(Ordering::Relaxed), 0);
    }
    #[test]
    fn literal_regex_alternation_required_repetition_and_unknown_branches() {
        let mut index = TrigramIndex::default();
        for (id, bytes) in [
            (1, &b"Alpha foo"[..]),
            (5, b"ALPHA bar"),
            (9, b"bee foo"),
            (11, b"irrelevant"),
        ] {
            index.add_doc(id, bytes);
        }
        let candidates = |p, literal, fold| index.query_candidates(&plan_query(p, literal, fold));
        assert_eq!(
            candidates("alp", true, false),
            CandidateSet::Docs(vec![1, 5])
        );
        assert_eq!(
            candidates("ALPHA", true, true),
            CandidateSet::Docs(vec![1, 5])
        );
        assert_eq!(
            candidates(r"(?:alpha|bee).*(?:foo)+", false, false),
            CandidateSet::Docs(vec![1, 9])
        );
        assert_eq!(
            candidates(r"^(alpha)?bar$", false, false),
            CandidateSet::Docs(vec![5])
        );
        assert_eq!(candidates(r"alpha|.", false, false), CandidateSet::All);
        assert_eq!(candidates(r"(foo)*", false, false), CandidateSet::All);
        assert_eq!(candidates("ab", true, false), CandidateSet::All);
        assert_eq!(
            candidates(r"alpha\b", false, false),
            CandidateSet::Docs(vec![1, 5])
        );
    }

    #[test]
    fn identifier_masks_only_check_required_substrings() {
        let mut index = TrigramIndex::default();
        let padding = " ".repeat(300);
        let pieces = "get etU tUs Use ser erN rNa Nam ame";
        let files = [
            format!("{padding}prefixgetUserName_1"),
            format!("{padding}{pieces}"),
            pieces.to_string(), // too short for a mask; still a candidate
            format!("{padding}GETUSERNAME"),
            format!("{padding}otherChoice"),
        ];
        for (id, text) in files.iter().enumerate() {
            index.add_doc(id as u32, text);
        }
        for (pat, literal) in [
            ("getUserName", true),
            ("getUserName", false),
            (r"(getUserName)+_\d", false),
        ] {
            let hits = index.query_candidates(&plan_query(pat, literal, false));
            assert_eq!(hits, CandidateSet::Docs(vec![0, 2]), "{pat}");
        }
        for (pattern, fold) in [
            ("getUserName", true),
            ("(?i:getUserName)", false),
            ("getUserName|otherChoice", false),
            ("(?:getUserName)?otherChoice", false),
            (r"prefix.getUserName|GETUSERNAME", false),
            (r"\x67etUserName.*", false),
        ] {
            let matcher = regex::bytes::RegexBuilder::new(pattern)
                .case_insensitive(fold)
                .build()
                .unwrap();
            let candidates = index.query_candidates(&plan_query(pattern, false, fold));
            if let CandidateSet::Docs(ids) = candidates {
                for (id, text) in files.iter().enumerate() {
                    if matcher.is_match(text.as_bytes()) {
                        assert!(ids.contains(&(id as u32)), "{pattern} missed {id}");
                    }
                }
            }
        }
    }

    #[test]
    fn deferred_filters_keep_required_matches_and_release_memory_on_promotion() {
        let shared = Arc::new(AtomicUsize::new(0));
        let mut index = TrigramIndex::sharing(shared.clone());
        let padding = " ".repeat(512);
        let files =
            ["xTerm xhr", "foo.bar", "abc", "aKc", "xyz", "λ今夜"].map(|s| format!("{padding}{s}"));
        for (id, text) in files.iter().enumerate() {
            index.add_doc(id as u32, Document::from_bytes(text.as_bytes(), true));
        }
        assert_eq!(index.deferred_docs().count(), files.len());
        assert_eq!(
            index.query_candidates(&plan_query("xhr", true, false)),
            CandidateSet::Docs(vec![0])
        );
        for (pattern, fold) in [
            ("XTERM", true),
            (r"foo\.bar", false),
            ("(?:abc|xyz)", false),
            ("(xyz|foo).*bar", false),
            ("aKc", true),
            ("λ今夜", false),
            ("(?i:xterm)|xyz", false),
            ("(abc)?xhr", false),
        ] {
            let matcher = regex::bytes::RegexBuilder::new(pattern)
                .case_insensitive(fold)
                .build()
                .unwrap();
            let plan = plan_query(pattern, false, fold);
            if let CandidateSet::Docs(ids) = index.query_candidates(&plan) {
                for (id, text) in files.iter().enumerate() {
                    if matcher.is_match(text.as_bytes()) {
                        assert!(ids.contains(&(id as u32)), "{pattern} missed {id}");
                    }
                }
            }
        }
        let before = index.identifiers.heap;
        for (id, text) in files.iter().enumerate() {
            index.add_doc(id as u32, text);
        }
        index.compact();
        assert_eq!(index.deferred_docs().count(), 0);
        assert!(index.identifiers.heap < before);
        assert_eq!(index.bytes, shared.load(Ordering::Relaxed));
        drop(index);
        assert_eq!(shared.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn dropped_deferred_masks_cannot_hide_matches() {
        let mut index = TrigramIndex::default();
        // Permit only the slot and its deferred posting.
        index.budget = index.addition_cost(0, &[DEFERRED]);
        let text = format!("{}abc longIdentifier", " ".repeat(512));
        index.add_doc(1, Document::from_bytes(text.as_bytes(), true));
        assert!(index.signatures_full());
        assert_eq!(index.identifiers.bytes(), 0);
        assert_eq!(index.deferred_docs().count(), 1);
        for pat in ["abc", "longIdentifier"] {
            assert_eq!(
                index.query_candidates(&plan_query(pat, true, false)),
                CandidateSet::Docs(vec![1])
            );
        }
    }

    #[test]
    fn identifier_masks_follow_live_slots_and_yield_space_to_postings() {
        let shared = Arc::new(AtomicUsize::new(0));
        let mut t = TrigramIndex::sharing(shared.clone());
        let text = |s: &str| format!("{}{s}", " ".repeat(2048));
        let needle = "longIdentifier";
        let query = plan_query(needle, false, false);
        t.add_doc(1, text(needle));
        t.add_doc(2, "small");
        t.add_doc(3, text(needle));
        t.add_doc(1, text("LONGIDENTIFIER"));
        t.remove_doc(2);
        t.compact();
        assert_eq!(t.query_candidates(&query), CandidateSet::Docs(vec![3]));
        assert!(t.identifiers.bytes() > 0);
        assert_eq!(shared.load(Ordering::Relaxed), t.bytes);

        // The next posting cannot fit unless we reclaim the optional masks.
        let extra = t.addition_cost(t.slot_to_ext.len() as u32, &trigrams(b"xyz"));
        assert!(extra > 0);
        t.budget = t.bytes + extra - 1;
        t.add_doc(4, "xyz");
        assert!(t.unindexed_text_docs.is_empty());
        assert_eq!(t.identifiers.bytes(), 0);
        assert_eq!(t.query_candidates(&query), CandidateSet::Docs(vec![1, 3]));
        assert_eq!(shared.load(Ordering::Relaxed), t.bytes);
        assert!(t.bytes <= t.budget);
        drop(t);
        assert_eq!(shared.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn every_exact_unicode_or_inline_fold_survives_planning() {
        let mut index = TrigramIndex::default();
        let words = [
            "aKc", "aſc", "ſſſ", "ÉCOLE", "abc", "BAr", "BAZ", "αβγ", "foo123", "a.b", "FOOBAR",
        ];
        for (id, text) in words.iter().enumerate() {
            index.add_doc(id as u32, text.as_bytes());
        }
        for (pat, literal, fold) in [
            ("akc", true, true),
            ("asc", true, true),
            ("sss", true, true),
            ("école", true, true),
            ("(?i:akc|bar|baz)", false, false),
            ("(?:αβγ|foo)[0-9]*", false, false),
            ("a.b", true, false),
            ("(?i)fooBAR", false, false),
            ("a.b", false, true),
        ] {
            let source = if literal {
                regex::escape(pat)
            } else {
                pat.to_owned()
            };
            let re = regex::bytes::RegexBuilder::new(&source)
                .case_insensitive(fold)
                .build()
                .unwrap();
            let candidates = index.query_candidates(&plan_query(pat, literal, fold));
            for (id, text) in words
                .iter()
                .enumerate()
                .filter(|(_, s)| re.is_match(s.as_bytes()))
            {
                assert!(
                    matches!(&candidates, CandidateSet::All)
                        || matches!(&candidates,CandidateSet::Docs(ids) if ids.contains(&(id as u32))),
                    "{pat} missed {text}"
                );
            }
        }
    }

    #[test]
    fn budget_overflow_oversize_binary_and_removal_never_lose_text() {
        let mut index = TrigramIndex::default();
        index.budget = 500;
        index.add_doc(8, b"Needle");
        assert!(!index.unindexed_text_docs.contains(&8));
        let charged = index.bytes;
        index.add_doc(2, b"a large alphabet of other unique trigrams");
        assert!(index.unindexed_text_docs.contains(&2));
        let mut huge = vec![b'x'; MAX_INDEXED_FILE_BYTES as usize + 1];
        index.add_doc(3, &huge);
        huge[8191] = 0;
        index.add_doc(4, &huge);
        assert!(index.is_binary(4));
        assert_eq!(index.bytes, charged);
        assert_eq!(
            index.query_candidates(&plan_query("needle", true, false)),
            CandidateSet::Docs(vec![2, 3, 8])
        );
        index.remove_doc(8);
        assert_eq!(index.bytes, 0);
        index.add_doc(2, b"abc");
        assert!(!index.unindexed_text_docs.contains(&2));
        index.add_doc(3, b"def");
        index.remove_doc(4);
        assert!(!index.is_binary(4));
        assert_eq!(
            index.query_candidates(&plan_query("abc", true, false)),
            CandidateSet::Docs(vec![2])
        );
        index.remove_doc(2);
        index.remove_doc(3);
        assert_eq!(index.bytes, 0);
    }

    #[test]
    fn postings_stay_sorted_through_replacement_growth_and_shrinkage() {
        let mut index = TrigramIndex::default();
        for i in (0..128).rev() {
            index.add_doc(i, b"abcabc");
        }
        for i in (0..128).step_by(2) {
            index.add_doc(i, b"def");
        }
        let odd: Vec<_> = (1..128).step_by(2).collect();
        assert_eq!(
            index.query_candidates(&plan_query("ABC", true, false)),
            CandidateSet::Docs(odd)
        );
        for i in 0..128 {
            index.remove_doc(i);
        }
        assert_eq!(index.bytes, 0);
        assert!(
            index.postings.is_empty()
                && index.ext_to_slot.is_empty()
                && index.slot_to_ext.is_empty()
        );
    }

    #[test]
    fn workspaces_share_the_cap_and_eviction_releases_the_reservation() {
        let used = Arc::new(AtomicUsize::new(0));
        let mut a = TrigramIndex::sharing(used.clone());
        let mut b = TrigramIndex::sharing(used.clone());
        a.budget = 500;
        b.budget = 500;
        a.add_doc(1, b"needle");
        b.add_doc(1, b"needle");
        assert!(b.unindexed_text_docs.contains(&1) && b.bytes == 0);
        assert_eq!(a.bytes, used.load(Ordering::Relaxed));
        drop(a);
        b.add_doc(1, b"needle");
        assert!(!b.unindexed_text_docs.contains(&1));
        drop(b);
        assert_eq!(used.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn delta_varint_compaction_and_extreme_doc_ids_stay_exact() {
        let used = Arc::new(AtomicUsize::new(0));
        let mut index = TrigramIndex::sharing(used.clone());
        // Insert enough documents to force inline -> heap promotion and multi-byte varint gaps,
        // including u32::MAX as an external doc ID.
        for i in 0..600u32 {
            let body = if i % 200 == 0 {
                format!("common_token rare_marker_{i} wide_gap_token")
            } else {
                format!("common_token filler_{i}")
            };
            index.add_doc(i, body.as_bytes());
        }
        index.add_doc(u32::MAX, b"common_token wide_gap_token sentinel_max");
        assert_eq!(
            index.query_candidates(&plan_query("wide_gap_token", true, false)),
            CandidateSet::Docs(vec![0, 200, 400, u32::MAX])
        );
        assert_eq!(
            index.query_candidates(&plan_query("sentinel_max", true, false)),
            CandidateSet::Docs(vec![u32::MAX])
        );
        // Trigger automatic compaction (256 dead slots and >= 25% dead).
        let bytes_before = index.bytes;
        for i in 0..256u32 {
            index.remove_doc(i);
        }
        assert_eq!(
            index.dead_slots, 0,
            "compaction should trigger at 256 dead slots"
        );
        for i in 256..350u32 {
            index.remove_doc(i);
        }
        assert_eq!(index.dead_slots, 94);
        assert!(index.bytes < bytes_before);
        assert_eq!(index.bytes, used.load(Ordering::Relaxed));
        assert_eq!(
            index.query_candidates(&plan_query("wide_gap_token", true, false)),
            CandidateSet::Docs(vec![400, u32::MAX])
        );
        // Budget pressure compaction: replacing a doc under tight budget compacts dead slots first.
        let mut tight = TrigramIndex::default();
        tight.budget = 900;
        tight.add_doc(1, b"alpha_one");
        tight.add_doc(2, b"beta_two");
        assert!(!tight.unindexed_text_docs.contains(&1));
        assert!(!tight.unindexed_text_docs.contains(&2));
        tight.remove_doc(1);
        assert_eq!(tight.dead_slots, 1);
        tight.add_doc(3, b"gamma_thr");
        assert!(!tight.unindexed_text_docs.contains(&3));
        assert_eq!(
            tight.query_candidates(&plan_query("gamma_thr", true, false)),
            CandidateSet::Docs(vec![3])
        );
        assert_eq!(
            tight.query_candidates(&plan_query("alpha_one", true, false)),
            CandidateSet::Docs(vec![])
        );
    }

    #[test]
    fn budget_accounting_covers_container_capacity_and_amortizes_full_budget_replacements() {
        let storage_floor = |t: &TrigramIndex| -> usize {
            let posting_heap: usize = t.postings.values().map(Posting::heap_bytes).sum();
            t.postings.capacity() * std::mem::size_of::<(u32, Posting)>()
                + posting_heap
                + t.ext_to_slot.capacity() * std::mem::size_of::<(u32, u32)>()
                + t.slot_to_ext.capacity() * std::mem::size_of::<u32>()
                + t.identifiers.bytes()
                + t.slot_live.capacity() * std::mem::size_of::<u64>()
        };
        let mut t = TrigramIndex::default();
        for i in 0..257u32 {
            t.add_doc(
                i,
                Document::Indexed(
                    Box::new([0x616161 + (i / 26) * 256 + (i % 26)]),
                    IdentifierMask::default(),
                ),
            );
            assert!(
                t.bytes >= storage_floor(&t),
                "charged bytes {} fell below storage floor {} at doc {i}",
                t.bytes,
                storage_floor(&t)
            );
        }
        for i in 0..256u32 {
            t.remove_doc(i);
        }
        assert_eq!(t.dead_slots, 0);
        assert!(t.bytes >= storage_floor(&t));
        assert_eq!(t.bytes, t.shared_bytes.load(Ordering::Relaxed));
        t.remove_doc(256);
        assert_eq!(t.bytes, 0);
        assert_eq!(storage_floor(&t), 0);
        assert_eq!(t.shared_bytes.load(Ordering::Relaxed), 0);

        // Equal-sized replacements at a full budget must not compact on every single update.
        let mut full = TrigramIndex::default();
        for i in 0..512u32 {
            full.add_doc(
                i,
                Document::Indexed(
                    Box::new([0x616161 + (i / 26) * 256 + (i % 26)]),
                    IdentifierMask::default(),
                ),
            );
        }
        full.budget = full.bytes;
        let mut compactions = 0usize;
        for i in 0..512u32 {
            let prev_dead = full.dead_slots;
            full.add_doc(
                i,
                Document::Indexed(
                    Box::new([0x616161 + (i / 26) * 256 + (i % 26)]),
                    IdentifierMask::default(),
                ),
            );
            if full.dead_slots < prev_dead {
                compactions += 1;
            }
        }
        assert!(
            compactions <= 8,
            "expected amortized compaction count <= 8 across 512 replacements, got {compactions}"
        );
        for i in [0u32, 127, 255, 511] {
            let g = 0x616161 + (i / 26) * 256 + (i % 26);
            let plan = QueryPlan::Narrow(TrigramExpr::Trigram(g), None);
            match full.query_candidates(&plan) {
                CandidateSet::Docs(docs) => assert!(docs.contains(&i), "doc {i} lost"),
                CandidateSet::All => {}
            }
        }

        // Tombstones in ext_to_slot must never allow shared_bytes to exceed budget.
        let mut tomb = TrigramIndex::default();
        for i in 0..8u32 {
            tomb.add_doc(i, b"abc");
        }
        tomb.budget = tomb.bytes;
        for round in 0..32u32 {
            let id = round % 7;
            tomb.remove_doc(id);
            tomb.add_doc(100 + round, b"abc");
            assert!(
                tomb.shared_bytes.load(Ordering::Relaxed) <= tomb.budget,
                "shared_bytes {} exceeded budget {} on round {round}",
                tomb.shared_bytes.load(Ordering::Relaxed),
                tomb.budget
            );
        }

        // Replacing a tiny 3-byte doc alongside a huge doc at full budget must not compact.
        let mut skew = TrigramIndex::default();
        let big_grams: Vec<u32> = (0..4000u32)
            .map(|i| 0x610000 + (i / 256) * 256 + (i % 256))
            .collect();
        skew.add_doc(
            1,
            Document::Indexed(big_grams.into_boxed_slice(), IdentifierMask::default()),
        );
        skew.add_doc(2, b"xyz");
        skew.budget = skew.bytes;
        let mut skew_compactions = 0usize;
        for _ in 0..64 {
            let prev = skew.dead_slots;
            skew.add_doc(2, b"xyz");
            if skew.dead_slots < prev {
                skew_compactions += 1;
            }
        }
        assert_eq!(skew_compactions, 0);
    }
}
