//! Verifies that a registered PID still belongs to an OpenCode CLI background service before
//! terminating it, so PID reuse can never make the sidecar kill an unrelated process.

#![deny(unsafe_code)]

#[cfg(unix)]
use std::process::{Command, Stdio};

pub(super) fn is_service_process(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let Some(name) = image_name(pid) else { return false };
    // Official Electron Desktop and OpenCode (Rune) are GUI processes, never the CLI service.
    if name == "OpenCode.exe" || name.eq_ignore_ascii_case("opencode-desktop.exe") {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    matches!(stem, "opencode" | "opencode-cli" | "opencode-dev" | "opencode-cli-dev")
}

#[cfg(unix)]
fn image_name(pid: u32) -> Option<String> {
    #[cfg(target_os = "linux")]
    if let Ok(exe) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        return exe.file_name().and_then(|n| n.to_str()).map(str::to_owned);
    }
    let output = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&output.stdout);
    let name = raw.trim();
    if name.is_empty() {
        return None;
    }
    std::path::Path::new(name).file_name()?.to_str().map(str::to_owned)
}

#[cfg(windows)]
fn image_name(pid: u32) -> Option<String> {
    win::process_image_name(pid)
}

#[cfg(not(any(unix, windows)))]
fn image_name(_pid: u32) -> Option<String> {
    None
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
    };

    pub(super) fn process_image_name(pid: u32) -> Option<String> {
        // SAFETY: opens a non-inheritable query handle to `pid`; non-null handles are wrapped immediately.
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        // SAFETY: `raw` is a fresh owned handle returned by OpenProcess.
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut buf = [0u16; 32768];
        let mut len = buf.len() as u32;
        // SAFETY: `buf` is valid for `len` UTF-16 code units and `handle` is a live query handle.
        let ok = unsafe {
            QueryFullProcessImageNameW(handle.as_raw_handle(), 0, buf.as_mut_ptr(), &raw mut len)
        };
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit(['\\', '/']).next().map(str::to_owned)
    }
}
