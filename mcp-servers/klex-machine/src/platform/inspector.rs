//! Native primitives used by the Cloud inspector.
use std::path::Path;
type Ticks = (u64, u64);

#[cfg(target_os = "macos")]
mod darwin {
    pub const PROCESSOR_CPU_LOAD_INFO: libc::c_int = 2;
    pub const CPU_STATE_MAX: usize = 4;
    pub const CPU_STATE_IDLE: usize = 2;
    pub const HOST_VM_INFO64: libc::c_int = 4;
    pub const RENAME_EXCL: libc::c_uint = 0x00000004;

    // Darwin's mach/vm_statistics.h, including the rev2 swapped_count field.
    #[repr(C, align(8))]
    pub struct VmStatistics64 {
        pub free_count: u32,
        pub active_count: u32,
        pub inactive_count: u32,
        pub wire_count: u32,
        pub zero_fill_count: u64,
        pub reactivations: u64,
        pub pageins: u64,
        pub pageouts: u64,
        pub faults: u64,
        pub cow_faults: u64,
        pub lookups: u64,
        pub hits: u64,
        pub purges: u64,
        pub purgeable_count: u32,
        pub speculative_count: u32,
        pub decompressions: u64,
        pub compressions: u64,
        pub swapins: u64,
        pub swapouts: u64,
        pub compressor_page_count: u32,
        pub throttled_count: u32,
        pub external_page_count: u32,
        pub internal_page_count: u32,
        pub total_uncompressed_pages_in_compressor: u64,
        pub swapped_count: u64,
    }

    unsafe extern "C" {
        pub static mach_task_self_: libc::mach_port_t;
        pub fn mach_host_self() -> libc::mach_port_t;
        pub fn mach_port_deallocate(
            task: libc::mach_port_t,
            name: libc::mach_port_t,
        ) -> libc::kern_return_t;
        pub fn host_processor_info(
            host: libc::mach_port_t,
            flavor: libc::c_int,
            processor_count: *mut libc::natural_t,
            info: *mut *mut libc::integer_t,
            count: *mut libc::mach_msg_type_number_t,
        ) -> libc::kern_return_t;
        pub fn vm_deallocate(
            task: libc::mach_port_t,
            address: libc::vm_address_t,
            size: libc::vm_size_t,
        ) -> libc::kern_return_t;
        pub fn host_statistics64(
            host: libc::mach_port_t,
            flavor: libc::c_int,
            info: *mut libc::integer_t,
            count: *mut libc::mach_msg_type_number_t,
        ) -> libc::kern_return_t;
        pub fn renamex_np(
            from: *const libc::c_char,
            to: *const libc::c_char,
            flags: libc::c_uint,
        ) -> libc::c_int;
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn native_load() -> std::io::Result<(Ticks, u64, u64)> {
    let stat = std::fs::read_to_string("/proc/stat")?;
    let ticks: Vec<u64> = stat
        .lines()
        .next()
        .unwrap_or("")
        .split_whitespace()
        .skip(1)
        .take(8)
        .filter_map(|s| s.parse().ok())
        .collect();
    if ticks.len() < 4 {
        return Err(std::io::Error::other("Invalid /proc/stat"));
    }
    let mem = std::fs::read_to_string("/proc/meminfo")?;
    let value = |key: &str| {
        mem.lines()
            .find_map(|line| {
                line.strip_prefix(key)?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
            .map(|n| n * 1024)
            .ok_or_else(|| std::io::Error::other("Invalid /proc/meminfo"))
    };
    let total = value("MemTotal:")?;
    let available = value("MemAvailable:")?;
    Ok((
        (
            ticks.iter().sum(),
            ticks[3] + ticks.get(4).copied().unwrap_or(0),
        ),
        total.saturating_sub(available),
        total,
    ))
}

#[cfg(unix)]
pub(crate) fn disk(workspace: &Path) -> std::io::Result<(u64, u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(workspace.as_os_str().as_bytes())?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // statvfs initializes the complete output on success.
    if unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    #[allow(clippy::unnecessary_cast)]
    Ok((
        info.f_blocks as u64 * info.f_frsize as u64,
        info.f_bfree as u64 * info.f_frsize as u64,
        info.f_bavail as u64 * info.f_frsize as u64,
    ))
}

#[cfg(windows)]
pub(crate) fn native_load() -> std::io::Result<(Ticks, u64, u64)> {
    use windows_sys::Win32::{
        Foundation::FILETIME,
        System::{
            SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::GetSystemTimes,
        },
    };
    let (mut idle, mut kernel, mut user): (FILETIME, FILETIME, FILETIME) =
        unsafe { std::mem::zeroed() };
    let mut memory: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    memory.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0
        || unsafe { GlobalMemoryStatusEx(&mut memory) } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
    Ok((
        (ticks(kernel) + ticks(user), ticks(idle)),
        memory.ullTotalPhys.saturating_sub(memory.ullAvailPhys),
        memory.ullTotalPhys,
    ))
}

#[cfg(windows)]
pub(crate) fn disk(workspace: &Path) -> std::io::Result<(u64, u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    let path: Vec<u16> = workspace.as_os_str().encode_wide().chain(Some(0)).collect();
    let (mut available, mut total, mut free) = (0, 0, 0);
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            &mut total,
            &mut free,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok((total, free, available))
}

#[cfg(target_os = "macos")]
pub(crate) fn native_load() -> std::io::Result<(Ticks, u64, u64)> {
    // Mach owns the processor array; release it after summing cumulative ticks.
    unsafe {
        let host = darwin::mach_host_self();
        let task = darwin::mach_task_self_;
        let mut count = 0;
        let mut processors = 0;
        let mut info: *mut libc::integer_t = std::ptr::null_mut();
        if darwin::host_processor_info(
            host,
            darwin::PROCESSOR_CPU_LOAD_INFO,
            &mut processors,
            &mut info,
            &mut count,
        ) != libc::KERN_SUCCESS
        {
            darwin::mach_port_deallocate(task, host);
            return Err(std::io::Error::other("host_processor_info failed"));
        }
        let values = std::slice::from_raw_parts(info, count as usize);
        let mut ticks = (0, 0);
        for cpu in values.chunks_exact(darwin::CPU_STATE_MAX) {
            ticks.0 += cpu.iter().map(|v| *v as u32 as u64).sum::<u64>();
            ticks.1 += cpu[darwin::CPU_STATE_IDLE] as u32 as u64;
        }
        darwin::vm_deallocate(
            task,
            info as libc::vm_address_t,
            count as libc::vm_size_t * std::mem::size_of::<libc::integer_t>() as libc::vm_size_t,
        );
        let mut vm: darwin::VmStatistics64 = std::mem::zeroed();
        let mut vm_count =
            (std::mem::size_of_val(&vm) / std::mem::size_of::<libc::integer_t>()) as u32;
        let status = darwin::host_statistics64(
            host,
            darwin::HOST_VM_INFO64,
            &mut vm as *mut _ as *mut libc::integer_t,
            &mut vm_count,
        );
        darwin::mach_port_deallocate(task, host);
        if status != libc::KERN_SUCCESS {
            return Err(std::io::Error::other("host_statistics64 failed"));
        }
        let total = crate::platform::macos::total_memory()
            .ok_or_else(|| std::io::Error::other("hw.memsize failed"))?;
        let page = libc::sysconf(libc::_SC_PAGESIZE);
        if page <= 0 {
            return Err(std::io::Error::last_os_error());
        }
        let available = (u64::from(vm.free_count) + u64::from(vm.inactive_count)) * page as u64;
        Ok((ticks, total.saturating_sub(available), total))
    }
}

pub(crate) fn move_path(from: &Path, to: &Path, overwrite: bool) -> std::io::Result<()> {
    if overwrite {
        return std::fs::rename(from, to);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from_c = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let to_c = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        // Both paths are valid NUL-terminated strings; NOREPLACE atomically enforces conflicts.
        if unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                from_c.as_ptr(),
                libc::AT_FDCWD,
                to_c.as_ptr(),
                1u32, // RENAME_NOREPLACE in the Linux kernel ABI.
            )
        } == 0
        {
            Ok(())
        } else {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ENOSYS) {
                return Err(error);
            }
            // Older kernels lack renameat2. Include dangling symlinks as conflicts
            // and propagate lookup errors. This fallback cannot prevent a race
            // with another process creating the destination after the check.
            match std::fs::symlink_metadata(to) {
                Ok(_) => Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::rename(from, to)
                }
                Err(error) => Err(error),
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let from = std::ffi::CString::new(from.as_os_str().as_bytes())?;
        let to = std::ffi::CString::new(to.as_os_str().as_bytes())?;
        if unsafe { darwin::renamex_np(from.as_ptr(), to.as_ptr(), darwin::RENAME_EXCL) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        if unsafe {
            windows_sys::Win32::Storage::FileSystem::MoveFileExW(from.as_ptr(), to.as_ptr(), 0)
        } != 0
        {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
}

pub(crate) fn signal_number(name: &str) -> Option<i64> {
    #[cfg(unix)]
    {
        [
            ("SIGHUP", libc::SIGHUP),
            ("SIGINT", libc::SIGINT),
            ("SIGQUIT", libc::SIGQUIT),
            ("SIGILL", libc::SIGILL),
            ("SIGABRT", libc::SIGABRT),
            ("SIGFPE", libc::SIGFPE),
            ("SIGKILL", libc::SIGKILL),
            ("SIGSEGV", libc::SIGSEGV),
            ("SIGPIPE", libc::SIGPIPE),
            ("SIGALRM", libc::SIGALRM),
            ("SIGTERM", libc::SIGTERM),
            ("SIGBUS", libc::SIGBUS),
            ("SIGUSR1", libc::SIGUSR1),
            ("SIGUSR2", libc::SIGUSR2),
            ("SIGTRAP", libc::SIGTRAP),
            ("SIGXCPU", libc::SIGXCPU),
            ("SIGXFSZ", libc::SIGXFSZ),
            ("SIGSYS", libc::SIGSYS),
            ("SIGCHLD", libc::SIGCHLD),
            ("SIGCONT", libc::SIGCONT),
            ("SIGSTOP", libc::SIGSTOP),
            ("SIGTSTP", libc::SIGTSTP),
            ("SIGTTIN", libc::SIGTTIN),
            ("SIGTTOU", libc::SIGTTOU),
            ("SIGURG", libc::SIGURG),
            ("SIGVTALRM", libc::SIGVTALRM),
            ("SIGPROF", libc::SIGPROF),
            ("SIGWINCH", libc::SIGWINCH),
            ("SIGIO", libc::SIGIO),
        ]
        .iter()
        .find(|(signal, _)| *signal == name)
        .map(|(_, value)| i64::from(*value))
        .or_else(|| {
            name.strip_prefix("SIG")
                .and_then(|value| value.parse().ok())
        })
    }
    #[cfg(not(unix))]
    {
        let _ = name;
        None
    }
}
