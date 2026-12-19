//! Darwin's getattrlistbulk(2) for unordered disk usage. Decode the packed
//! records as bytes: even the 64-bit fields are only four-byte aligned.

use std::ffi::CStr;

// sys/attr.h (not exported by libc). On success this field can be absent
// even when requested. When present it comes before the name reference.
const ATTR_CMN_ERROR: u32 = 0x2000_0000;
const VREG: u32 = 1; // sys/vnode.h

#[cfg(target_os = "macos")]
const COMMON: u32 = libc::ATTR_CMN_RETURNED_ATTRS
    | libc::ATTR_CMN_NAME
    | libc::ATTR_CMN_OBJTYPE
    | libc::ATTR_CMN_FLAGS;
#[cfg(target_os = "macos")]
const FILE: u32 =
    libc::ATTR_FILE_LINKCOUNT | libc::ATTR_FILE_ALLOCSIZE | libc::ATTR_FILE_DATALENGTH;

// Exercise the wire parser with Darwin fixtures on other Unix test hosts too.
#[cfg(not(target_os = "macos"))]
const COMMON: u32 = 0x8004_0009;
#[cfg(not(target_os = "macos"))]
const FILE: u32 = 0x205;

#[derive(Debug, PartialEq)]
struct Sizes {
    logical: u64,
    allocated: u64,
}

struct Entry<'a> {
    name: &'a CStr,
    single_file: Option<Sizes>,
}

fn next_entry<'a>(page: &mut &'a [u8]) -> Option<Entry<'a>> {
    let len = u32::from_ne_bytes(*page.first_chunk()?) as usize;
    let (record, rest) = page.split_at_checked(len)?;
    let word = |at| Some(u32::from_ne_bytes(*record.get(at..)?.first_chunk()?));
    let size = |at| u64::try_from(i64::from_ne_bytes(*record.get(at..)?.first_chunk()?)).ok();

    // length, attribute_set_t (common, volume, directory, file, fork),
    // optional error, attrreference_t, object type, flags, file fields.
    let common = word(4)?;
    if common & !ATTR_CMN_ERROR != COMMON || word(8)? != 0 || word(12)? != 0 || word(20)? != 0 {
        return None;
    }
    let reference = if common & ATTR_CMN_ERROR != 0 {
        if word(24)? != 0 {
            return None;
        }
        28
    } else {
        24
    };
    // attr_dataoffset is relative to the reference, not to the record.
    let offset = usize::try_from(word(reference)? as i32).ok()?;
    let start = reference.checked_add(offset)?;
    let end = start.checked_add(word(reference + 4)? as usize)?;
    let name = CStr::from_bytes_with_nul(record.get(start..end)?).ok()?;
    if offset < 16
        || matches!(name.to_bytes(), b"" | b"." | b"..")
        || name.to_bytes().contains(&b'/')
    {
        return None;
    }

    // Resolve directories (including mount points and firmlinks), links,
    // compressed files and incomplete records with fstatat, not assumptions
    // about the sizes or identities reported by the underlying volume.
    let file = word(16)?;
    if file == FILE && offset < 36 {
        return None;
    }
    let single_file = if word(reference + 8)? == VREG
        && word(reference + 12)? == 0
        && file == FILE
        && word(reference + 16)? == 1
    {
        // XNU vn_stat uses va_data_size for st_size and rounds the *total*
        // allocation up to 512-byte st_blocks. A sparse file can use zero.
        Some(Sizes {
            allocated: size(reference + 20)?.next_multiple_of(512),
            logical: size(reference + 28)?,
        })
    } else {
        None
    };
    *page = rest;
    Some(Entry { name, single_file })
}

#[cfg(target_os = "macos")]
pub(super) fn scan(
    dir: &std::path::Path,
    cancel: &std::sync::atomic::AtomicBool,
) -> Option<Vec<super::DirEntryInfo>> {
    use super::{DirEntryInfo, dir_entry_from_stat, stat_at};
    use std::cell::RefCell;
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::sync::atomic::Ordering;

    #[repr(align(8))]
    struct Page([u8; 32 * 1024]);
    thread_local! {
        static BUFFER: RefCell<Page> = const { RefCell::new(Page([0; 32 * 1024])) };
    }

    let directory = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(dir)
        .ok()?;
    let fd = directory.as_raw_fd();
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: COMMON | ATTR_CMN_ERROR,
        volattr: 0,
        dirattr: 0,
        fileattr: FILE,
        forkattr: 0,
    };
    BUFFER.with_borrow_mut(|buffer| {
        let mut found = Vec::new();
        loop {
            if cancel.load(Ordering::Relaxed) {
                return None;
            }
            // SAFETY: the fd stays open, attrs is initialized, and the calling
            // thread exclusively holds this aligned buffer for the whole page.
            let count = unsafe {
                libc::getattrlistbulk(
                    fd,
                    (&raw mut attrs).cast(),
                    buffer.0.as_mut_ptr().cast(),
                    buffer.0.len(),
                    0,
                )
            };
            if count < 0 {
                return None;
            }
            if count == 0 {
                return Some(found);
            }
            let mut page = buffer.0.as_slice();
            for _ in 0..count {
                let entry = next_entry(&mut page)?;
                let bytes = entry.name.to_bytes();
                let name = std::ffi::OsStr::from_bytes(bytes).to_owned();
                let info = match entry.single_file {
                    Some(sizes) => DirEntryInfo {
                        name,
                        is_hidden: bytes.starts_with(b"."),
                        is_file: true,
                        logical_size: sizes.logical,
                        allocated_size: sizes.allocated,
                        nlink: Some(1),
                        ..Default::default()
                    },
                    None => dir_entry_from_stat(name, &stat_at(fd, entry.name).ok()?),
                };
                found.push(info);
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // The optional error shifts the start of the name reference by four bytes.
    fn file(error: Option<u32>, allocated: i64) -> Vec<u8> {
        let common = if error.is_some() {
            0xa004_0009
        } else {
            0x8004_0009
        };
        let mut bytes: Vec<_> = [72, common, 0, 0, 0x205, 0]
            .into_iter()
            .chain(error)
            .chain([36, 5, 1, 0, 1])
            .flat_map(u32::to_ne_bytes)
            .collect();
        bytes.extend(allocated.to_ne_bytes());
        bytes.extend(8000i64.to_ne_bytes());
        bytes.extend(b"name\0");
        bytes.resize(72, 0);
        bytes
    }

    #[test]
    fn variable_records_preserve_logical_and_allocated_sizes() {
        let mut bytes = file(None, 513);
        bytes.extend(file(Some(0), 0));
        let mut page = bytes.as_slice();
        for allocated in [1024, 0] {
            let entry = next_entry(&mut page).unwrap();
            assert_eq!(entry.name, c"name");
            assert_eq!(
                entry.single_file,
                Some(Sizes {
                    logical: 8000,
                    allocated
                })
            );
        }
        assert!(page.is_empty());
    }

    #[test]
    fn special_or_incomplete_entries_require_stat_and_bad_pages_abort() {
        // Missing file attributes, directory, symlink, flags and multiple links.
        for (pos, value) in [(16, 1u32), (32, 2), (32, 5), (36, 32), (40, 2)] {
            let mut bytes = file(None, 512);
            bytes[pos..pos + 4].copy_from_slice(&value.to_ne_bytes());
            assert_eq!(next_entry(&mut bytes.as_slice()).unwrap().single_file, None);
        }
        for (pos, value) in [
            (0, 0u32),
            (0, 73),
            (4, 0),
            (24, 8),
            (24, u32::MAX),
            (28, 100),
        ] {
            let mut bytes = file(None, 512);
            bytes[pos..pos + 4].copy_from_slice(&value.to_ne_bytes());
            assert!(next_entry(&mut bytes.as_slice()).is_none());
        }
        for bytes in [file(Some(5), 512), file(None, -1)] {
            assert!(next_entry(&mut bytes.as_slice()).is_none());
        }
        let bytes = file(None, 512);
        for len in 0..bytes.len() {
            assert!(next_entry(&mut &bytes[..len]).is_none());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bulk_listing_matches_lstat_for_files_links_and_directories() {
        use crate::fs::tests::Temp;
        use std::fs;
        use std::sync::atomic::AtomicBool;

        let t = Temp::new();
        let path = t.write("plain", b"hello");
        fs::File::create(t.0.join("sparse"))
            .unwrap()
            .set_len(1 << 20)
            .unwrap();
        let hard = t.write("first", b"hard");
        fs::hard_link(hard, t.0.join("second")).unwrap();
        fs::create_dir(t.0.join(".hidden")).unwrap();
        std::os::unix::fs::symlink(path, t.0.join("sym")).unwrap();
        let entries = scan(&t.0, &AtomicBool::new(false)).unwrap();
        assert_eq!(entries.len(), 6);
        for e in entries {
            let expected = super::super::entry_info(&t.0.join(&e.name)).unwrap();
            assert_eq!(e.is_hidden, expected.is_hidden);
            assert_eq!(e.traversable(), expected.traversable());
            assert_eq!(e.is_symlink, expected.is_symlink);
            assert_eq!(e.nlink, expected.nlink);
            assert_eq!(e.logical_size, expected.logical_size);
            assert_eq!(e.allocated_size, expected.allocated_size);
            if e.name == "plain" {
                assert!(e.file_id.is_none(), "regular file fell back to stat");
            } else if e.nlink != Some(1) {
                assert_eq!(e.file_id, expected.file_id);
            }
        }
    }
}
