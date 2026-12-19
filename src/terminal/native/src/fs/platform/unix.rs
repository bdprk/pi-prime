use super::{DirEntryInfo, is_nonstandard_ascii_case_locale_name};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(any(target_os = "macos", test))]
mod bulk;

pub(super) fn mtime_ns(meta: &fs::Metadata) -> i128 {
    use std::os::unix::fs::MetadataExt;
    i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec())
}

pub fn entry_info(path: &Path) -> io::Result<DirEntryInfo> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path)?;
    Ok(DirEntryInfo {
        name: path.file_name().unwrap_or_default().into(),
        is_hidden: path
            .file_name()
            .unwrap_or_default()
            .as_encoded_bytes()
            .starts_with(b"."),
        is_dir: meta.is_dir(),
        is_file: meta.is_file(),
        is_symlink: meta.is_symlink(),
        is_reparse_point: false,
        logical_size: meta.size(),
        allocated_size: meta.blocks() * 512,
        mtime_ns: mtime_ns(&meta),
        file_id: Some((meta.dev(), meta.ino())),
        nlink: Some(meta.nlink()),
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnixScanMode {
    FullMetadata,
    FastTypes,
}

#[inline]
fn clear_errno() {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    unsafe {
        *libc::__errno_location() = 0;
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "dragonfly"
    ))]
    unsafe {
        *libc::__error() = 0;
    }
    #[cfg(any(target_os = "netbsd", target_os = "openbsd"))]
    unsafe {
        *libc::__errno() = 0;
    }
}

trait StatU64 {
    fn stat_u64(self) -> u64;
}
impl StatU64 for u64 {
    fn stat_u64(self) -> u64 {
        self
    }
}
impl StatU64 for u32 {
    fn stat_u64(self) -> u64 {
        u64::from(self)
    }
}
impl StatU64 for u16 {
    fn stat_u64(self) -> u64 {
        u64::from(self)
    }
}
impl StatU64 for i32 {
    fn stat_u64(self) -> u64 {
        self as u64
    }
}
impl StatU64 for i64 {
    fn stat_u64(self) -> u64 {
        self as u64
    }
}

fn stat_at(fd: libc::c_int, name: &std::ffi::CStr) -> io::Result<libc::stat> {
    let mut st = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(fd, name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(st)
}

fn dir_entry_from_stat(name: OsString, st: &libc::stat) -> DirEntryInfo {
    let fmt = st.st_mode & libc::S_IFMT;
    DirEntryInfo {
        is_hidden: name.as_encoded_bytes().starts_with(b"."),
        name,
        is_dir: fmt == libc::S_IFDIR,
        is_file: fmt == libc::S_IFREG,
        is_symlink: fmt == libc::S_IFLNK,
        is_reparse_point: false,
        logical_size: u64::try_from(st.st_size).unwrap_or(0),
        allocated_size: u64::try_from(st.st_blocks).unwrap_or(0).saturating_mul(512),
        mtime_ns: i128::from(st.st_mtime) * 1_000_000_000 + i128::from(st.st_mtime_nsec),
        file_id: Some((st.st_dev.stat_u64(), st.st_ino.stat_u64())),
        nlink: Some(st.st_nlink.stat_u64()),
    }
}

pub(in crate::fs) struct UnixDirReader {
    stream: *mut libc::DIR,
    dirfd: libc::c_int,
    mode: UnixScanMode,
}

impl Drop for UnixDirReader {
    fn drop(&mut self) {
        unsafe {
            libc::closedir(self.stream);
        }
    }
}

impl UnixDirReader {
    fn open_mode(dir: &Path, mode: UnixScanMode, flags: libc::c_int) -> io::Result<Self> {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let c_dir = CString::new(dir.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL byte in path"))?;
        let fd = unsafe {
            libc::open(
                c_dir.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | flags,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let raw_dir = unsafe { libc::fdopendir(fd) };
        if raw_dir.is_null() {
            let err = io::Error::last_os_error();
            unsafe {
                libc::close(fd);
            }
            return Err(err);
        }
        let dirfd = unsafe { libc::dirfd(raw_dir) };
        if dirfd < 0 {
            let err = io::Error::last_os_error();
            unsafe {
                libc::closedir(raw_dir);
            }
            return Err(err);
        }
        Ok(Self {
            stream: raw_dir,
            dirfd,
            mode,
        })
    }

    pub(in crate::fs) fn open_fast(dir: &Path, need_metadata: bool) -> io::Result<Self> {
        Self::open_mode(
            dir,
            if need_metadata {
                UnixScanMode::FullMetadata
            } else {
                UnixScanMode::FastTypes
            },
            0,
        )
    }

    pub(in crate::fs) fn open_full(dir: &Path) -> io::Result<Self> {
        Self::open_mode(dir, UnixScanMode::FullMetadata, 0)
    }

    pub(in crate::fs) fn child_kind(&self, name: &std::ffi::CStr) -> Option<(bool, bool)> {
        let st = stat_at(self.dirfd, name).ok()?;
        let fmt = st.st_mode & libc::S_IFMT;
        Some((fmt == libc::S_IFDIR, fmt == libc::S_IFREG))
    }

    pub(in crate::fs) fn next_entry(&mut self) -> io::Result<Option<DirEntryInfo>> {
        use std::ffi::CStr;
        use std::os::unix::ffi::OsStrExt;

        loop {
            clear_errno();
            let ent = unsafe { libc::readdir(self.stream) };
            if ent.is_null() {
                let err = io::Error::last_os_error();
                if err.raw_os_error().unwrap_or(0) != 0 {
                    return Err(err);
                }
                return Ok(None);
            }
            let name_ptr = unsafe { std::ptr::addr_of!((*ent).d_name).cast::<libc::c_char>() };
            let c_name = unsafe { CStr::from_ptr(name_ptr) };
            let name_bytes = c_name.to_bytes();
            if name_bytes == b"." || name_bytes == b".." {
                continue;
            }
            let name = std::ffi::OsStr::from_bytes(name_bytes).to_os_string();
            let info = if self.mode == UnixScanMode::FullMetadata {
                match stat_at(self.dirfd, c_name) {
                    Ok(st) => dir_entry_from_stat(name, &st),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                }
            } else {
                let d_type = unsafe { (*ent).d_type };
                let (is_dir, is_file, is_symlink) = match d_type {
                    libc::DT_DIR => (true, false, false),
                    libc::DT_REG => (false, true, false),
                    libc::DT_LNK => (false, false, true),
                    libc::DT_FIFO | libc::DT_CHR | libc::DT_BLK | libc::DT_SOCK => {
                        (false, false, false)
                    }
                    _ => {
                        let st = match stat_at(self.dirfd, c_name) {
                            Ok(st) => st,
                            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                            Err(e) => return Err(e),
                        };
                        let fmt = st.st_mode & libc::S_IFMT;
                        (
                            fmt == libc::S_IFDIR,
                            fmt == libc::S_IFREG,
                            fmt == libc::S_IFLNK,
                        )
                    }
                };
                DirEntryInfo {
                    is_hidden: name_bytes.starts_with(b"."),
                    name,
                    is_dir,
                    is_file,
                    is_symlink,
                    ..DirEntryInfo::default()
                }
            };
            return Ok(Some(info));
        }
    }
}

pub fn scan_dir_entries(dir: &Path, need_metadata: bool) -> io::Result<Vec<DirEntryInfo>> {
    let mut reader = UnixDirReader::open_fast(dir, need_metadata)?;
    let mut found = Vec::new();
    while let Some(info) = reader.next_entry()? {
        found.push(info);
    }
    Ok(found)
}

// du only needs type, sizes, and identities for multiply linked files.
// A bulk listing has no guaranteed readdir order. Never use it to order
// visible shell rows, and never publish a partial batch on fallback.
pub(in crate::fs) fn scan_du_entries(
    dir: &Path,
    _preserve_order: bool,
    cancel: &AtomicBool,
) -> io::Result<Vec<DirEntryInfo>> {
    #[cfg(target_os = "macos")]
    if !_preserve_order && let Some(entries) = bulk::scan(dir, cancel) {
        return Ok(entries);
    }
    let mut reader = UnixDirReader::open_mode(dir, UnixScanMode::FullMetadata, libc::O_NOFOLLOW)?;
    let mut entries = Vec::new();
    while !cancel.load(Ordering::Relaxed) {
        let Some(entry) = reader.next_entry()? else {
            break;
        };
        entries.push(entry);
    }
    Ok(entries)
}

pub fn long_path(path: &Path) -> std::path::PathBuf {
    path.to_path_buf()
}

pub fn ps_sort_key(name: &str) -> Vec<u8> {
    name.to_lowercase().into_bytes()
}

pub fn ps_has_nonstandard_ascii_case() -> bool {
    for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(val) = std::env::var(key)
            && !val.trim().is_empty()
        {
            return is_nonstandard_ascii_case_locale_name(&val);
        }
    }
    false
}
