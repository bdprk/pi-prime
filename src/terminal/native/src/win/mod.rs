mod conpty;
mod job;
mod procthreadattr;

pub use conpty::Console;
pub use job::JobObject;

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;

// Windows argv quoting for both CreateProcessW and service commands.
pub(crate) fn quoted(args: &[&OsStr]) -> Vec<u16> {
    let mut out = Vec::new();
    for (i, arg) in args.iter().enumerate() {
        if i > 0 {
            out.push(32);
            if !arg.is_empty() && arg.encode_wide().all(|c| c > 32 && c != 34) {
                out.extend(arg.encode_wide());
                continue;
            }
        }
        out.push(34);
        let mut slashes = 0;
        for c in arg.encode_wide() {
            if c == 92 {
                slashes += 1;
                continue;
            }
            out.extend(std::iter::repeat_n(
                92,
                if c == 34 { 2 * slashes + 1 } else { slashes },
            ));
            out.push(c);
            slashes = 0;
        }
        out.extend(std::iter::repeat_n(92, 2 * slashes));
        out.push(34);
    }
    out.push(0);
    out
}
