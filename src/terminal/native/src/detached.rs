//! Inspect the original session bridge and detached root without starting a bridge.
use anyhow::{Context, Result, ensure};
use std::ffi::OsString;

struct Process {
    stamp: String,
    #[cfg(windows)]
    _handle: std::os::windows::io::OwnedHandle,
}

fn pid(arg: &OsString) -> Result<i32> {
    let pid = arg.to_str().context("invalid PID")?.parse::<i32>()?;
    ensure!(pid > 1, "invalid PID");
    Ok(pid)
}

pub fn inspect(args: &[OsString]) -> Result<()> {
    let ids = args.iter().map(pid).collect::<Result<Vec<_>>>()?;
    println!("{}", stamps(ids));
    Ok(())
}

fn stamps(ids: impl IntoIterator<Item = i32>) -> serde_json::Value {
    let mut stamps = serde_json::Map::new();
    for pid in ids {
        // Absent = unknown (e.g. access denied). Only null means definitely gone.
        if let Ok(process) = lookup(pid) {
            stamps.insert(pid.to_string(), process.map(|p| p.stamp).into());
        }
    }
    serde_json::Value::Object(stamps)
}

pub fn stop(args: &[OsString]) -> Result<()> {
    ensure!(args.len() == 2, "expected PID and creation stamp");
    let pid = pid(&args[0])?;
    let Some(process) = lookup(pid)?.filter(|p| args[1] == p.stamp.as_str()) else {
        println!("gone");
        return Ok(());
    };
    #[cfg(unix)]
    {
        // Node's detached spawn creates a session whose leader owns this group.
        ensure!(
            unsafe { libc::getsid(pid) } == pid,
            "not a detached session"
        );
        super::unix::kill_group(pid)?;
    }
    #[cfg(windows)]
    {
        // Keep the verified process handle open across taskkill to pin the PID.
        windows::stop_tree(pid)?;
    }
    drop(process);
    println!("stopped");
    Ok(())
}

#[cfg(target_os = "linux")]
fn lookup(pid: i32) -> Result<Option<Process>> {
    let stat = match std::fs::read(format!("/proc/{pid}/stat")) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    // comm may contain invalid UTF-8, spaces, newlines and parentheses.
    let stat = String::from_utf8_lossy(&stat);
    let (_, tail) = stat.rsplit_once(") ").context("invalid proc stat")?;
    let mut fields = tail.split_ascii_whitespace();
    if matches!(fields.next(), Some("Z" | "X")) {
        return Ok(None);
    }
    let ticks = fields.nth(18).context("missing starttime")?;
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    Ok(Some(Process {
        stamp: format!("{}-{ticks}", boot.trim()),
    }))
}

#[cfg(target_os = "macos")]
fn lookup(pid: i32) -> Result<Option<Process>> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = size_of::<libc::proc_bsdinfo>() as i32;
    let bytes = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            std::ptr::from_mut(&mut info).cast(),
            size,
        )
    };
    if bytes != size {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ESRCH) {
            return Ok(None);
        }
        return Err(error.into());
    }
    Ok((info.pbi_status != libc::SZOMB).then(|| Process {
        stamp: format!("{}-{}", info.pbi_start_tvsec, info.pbi_start_tvusec),
    }))
}

#[cfg(windows)]
use windows::lookup;

#[cfg(windows)]
pub use windows::launch;

#[cfg(windows)]
mod windows {
    use super::*;
    use std::io;
    use std::os::windows::{
        ffi::OsStringExt, io::FromRawHandle, io::OwnedHandle, process::CommandExt,
    };
    use winapi::shared::winerror::ERROR_INVALID_PARAMETER;
    use winapi::um::processthreadsapi::{GetProcessTimes, OpenProcess};
    use winapi::um::synchapi::WaitForSingleObject;
    use winapi::um::sysinfoapi::GetSystemDirectoryW;
    use winapi::um::winbase::{CREATE_NO_WINDOW, WAIT_OBJECT_0};
    use winapi::um::winnt::{PROCESS_QUERY_LIMITED_INFORMATION, SYNCHRONIZE};

    // libuv puts ordinary children in a job that dies with Node. Start this
    // short-lived launcher detached, then give pwsh its own hidden console.
    // Only the launcher writes to the receipt pipe. The shell inherits the log.
    pub fn launch(args: &[OsString]) -> Result<()> {
        use std::os::windows::io::AsHandle;
        use std::process::{Command, Stdio};
        let [owner, shell, cmd] = args else {
            anyhow::bail!("expected bridge PID, shell and command");
        };
        let owner = pid(owner)?;
        crate::clear_std_handle_inherit()?;
        let log = io::stderr().as_handle().try_clone_to_owned()?;
        let child = Command::new(shell)
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(cmd)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(log)
            .stderr(Stdio::inherit())
            .spawn()?;
        // Capture creation times while the child handle still pins its PID.
        let pid = child.id() as i32;
        println!(
            "{}",
            serde_json::json!({ "pid": pid, "stamps": stamps([pid, owner]) })
        );
        Ok(())
    }

    pub(super) fn lookup(pid: i32) -> Result<Option<Process>> {
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                0,
                pid as u32,
            )
        };
        if raw.is_null() {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
                return Ok(None);
            }
            return Err(error.into());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw.cast()) };
        let (mut start, mut end, mut kernel, mut user) = unsafe { std::mem::zeroed() };
        if unsafe { GetProcessTimes(raw, &mut start, &mut end, &mut kernel, &mut user) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        if unsafe { WaitForSingleObject(raw, 0) } == WAIT_OBJECT_0 {
            return Ok(None);
        }
        Ok(Some(Process {
            stamp: format!("{}-{}", start.dwHighDateTime, start.dwLowDateTime),
            _handle: handle,
        }))
    }

    pub(super) fn stop_tree(pid: i32) -> Result<()> {
        let mut dir = [0u16; 260];
        let len = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
        ensure!(len > 0 && len < dir.len(), "missing system directory");
        let system = std::path::PathBuf::from(OsString::from_wide(&dir[..len]));
        let result = std::process::Command::new(system.join("taskkill.exe"))
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .output()?;
        ensure!(
            result.status.success(),
            "taskkill failed: {}",
            result.status
        );
        Ok(())
    }
}
