// Windows Job Object 管理：将客户端拉起的服务端 node 进程放入独立 Job Object，
// 服务退出或被停止时调用 TerminateJobObject 清理整棵进程树（包括已脱离父链的 detached 孙进程）。
// 注意：故意不设置 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE，以保留「关掉客户端不影响服务」的设计。
// 非 Windows 平台全部为 no-op。

use std::process::Child;

#[cfg(windows)]
mod imp {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};

    pub(crate) struct ServerJob {
        id: u64,
        handle: HANDLE,
    }

    // Win32 Job Object 句柄是进程级内核句柄，可跨线程使用和关闭
    unsafe impl Send for ServerJob {}

    impl ServerJob {
        /// 创建匿名 Job Object，不设置 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        pub(crate) fn create() -> Result<Self, String> {
            let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
                .map_err(|e| format!("CreateJobObjectW 失败：{e}"))?;
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            Ok(Self { id, handle })
        }

        /// 将子进程加入此 Job Object
        pub(crate) fn assign(&self, child: &Child) -> Result<(), String> {
            let proc_handle = HANDLE(child.as_raw_handle());
            unsafe { AssignProcessToJobObject(self.handle, proc_handle) }
                .map_err(|e| format!("AssignProcessToJobObject 失败：{e}"))
        }

        /// 终止 Job Object 内的所有进程（含已脱离父链的 detached 后代）
        pub(crate) fn terminate(&self) -> Result<(), String> {
            unsafe { TerminateJobObject(self.handle, 1) }
                .map_err(|e| format!("TerminateJobObject 失败：{e}"))
        }

        pub(crate) fn id(&self) -> u64 {
            self.id
        }
    }

    impl Drop for ServerJob {
        fn drop(&mut self) {
            // 未设置 KILL_ON_JOB_CLOSE，关闭句柄不会影响仍在运行的服务进程
            let _ = unsafe { CloseHandle(self.handle) };
        }
    }

    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    static CURRENT: Mutex<Option<ServerJob>> = Mutex::new(None);

    fn slot() -> std::sync::MutexGuard<'static, Option<ServerJob>> {
        CURRENT.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 创建新的 Job Object，将 child 加入其中，并存入全局单例；返回实例 id
    pub(crate) fn attach_current(child: &Child) -> Result<u64, String> {
        let job = ServerJob::create()?;
        job.assign(child)?;
        let id = job.id();
        *slot() = Some(job);
        Ok(id)
    }

    /// 仅当全局单例仍指向指定 id 的实例时，终止并清空（避免旧实例的 wait 线程误清新实例）
    pub(crate) fn terminate_and_clear(id: u64) {
        let job = {
            let mut g = slot();
            if g.as_ref().is_some_and(|j| j.id() == id) {
                g.take()
            } else {
                None
            }
        };
        if let Some(job) = job {
            let _ = job.terminate();
        }
    }

    /// 仅当全局单例仍指向指定 id 的实例时，释放句柄但不终止成员（服务正常退出：它已自行清理子进程，
    /// 留下的多是用户主动打开的终端等窗口，不能误杀）
    pub(crate) fn release(id: u64) {
        let mut g = slot();
        if g.as_ref().is_some_and(|j| j.id() == id) {
            g.take();
        }
    }

    /// 终止并清空当前持有的 Job Object；若当前确实持有 job 则返回 true
    pub(crate) fn terminate_current() -> bool {
        let job = slot().take();
        if let Some(job) = job {
            let _ = job.terminate();
            true
        } else {
            false
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::process::Child;

    pub(crate) fn attach_current(_child: &Child) -> Result<u64, String> {
        Ok(0)
    }

    pub(crate) fn terminate_and_clear(_id: u64) {}

    pub(crate) fn release(_id: u64) {}

    pub(crate) fn terminate_current() -> bool {
        false
    }
}

pub(crate) fn attach_current(child: &Child) -> Result<u64, String> {
    imp::attach_current(child)
}

pub(crate) fn terminate_and_clear(id: u64) {
    imp::terminate_and_clear(id);
}

pub(crate) fn release(id: u64) {
    imp::release(id);
}

pub(crate) fn terminate_current() -> bool {
    imp::terminate_current()
}

#[cfg(all(test, windows))]
mod tests {
    use super::imp::ServerJob;
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    fn is_process_alive(pid: u32) -> bool {
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(h, &mut code).is_ok();
            let _ = CloseHandle(h);
            ok && code == STILL_ACTIVE.0 as u32
        }
    }

    fn force_kill_pid(pid: u32) {
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(h, 1);
                let _ = CloseHandle(h);
            }
        }
    }

    struct CleanupGuard {
        pids: Vec<u32>,
        files: Vec<PathBuf>,
    }

    impl Drop for CleanupGuard {
        fn drop(&mut self) {
            for &pid in &self.pids {
                if is_process_alive(pid) {
                    force_kill_pid(pid);
                }
            }
            for f in &self.files {
                let _ = std::fs::remove_file(f);
            }
        }
    }

    fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if pred() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        pred()
    }

    fn spawn_node_script(script: &PathBuf) -> Child {
        let mut c = Command::new("node");
        c.arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
        c.spawn().expect("需要本机已安装 node 以运行 Job Object 测试")
    }

    #[test]
    fn terminate_kills_detached_grandchild() {
        let unique = format!(
            "cosyee-job-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir();
        let parent_js = dir.join(format!("{unique}-parent.mjs"));
        let middle_js = dir.join(format!("{unique}-middle.mjs"));
        let grandchild_js = dir.join(format!("{unique}-grandchild.mjs"));

        let mut guard = CleanupGuard {
            pids: Vec::new(),
            files: vec![parent_js.clone(), middle_js.clone(), grandchild_js.clone()],
        };

        // 孙进程：长时间存活，模拟脱离父链的后台子进程
        std::fs::write(&grandchild_js, "setTimeout(() => {}, 60000);\n").unwrap();

        // 中间层：spawn detached 孙进程后立刻退出，制造脱链孙进程
        std::fs::write(
            &middle_js,
            format!(
                r#"import {{ spawn }} from 'node:child_process';
const gc = spawn(process.execPath, [{:?}], {{ detached: true, stdio: 'ignore', windowsHide: true }});
gc.unref();
console.log(String(gc.pid));
process.exit(0);
"#,
                grandchild_js.to_string_lossy()
            ),
        )
        .unwrap();

        // 父进程：等 stdin 收到一行（确保已 assign 进 job）后再启动中间层，等中间层退出后输出孙进程 PID
        std::fs::write(
            &parent_js,
            format!(
                r#"import {{ spawnSync }} from 'node:child_process';
process.stdin.resume();
process.stdin.once('data', () => {{
  const r = spawnSync(process.execPath, [{:?}], {{ encoding: 'utf8', windowsHide: true }});
  console.log('GC_PID=' + r.stdout.trim());
  setTimeout(() => {{}}, 60000);
}});
"#,
                middle_js.to_string_lossy()
            ),
        )
        .unwrap();

        let job = ServerJob::create().expect("create job");
        let mut parent = spawn_node_script(&parent_js);
        guard.pids.push(parent.id());
        job.assign(&parent).expect("assign parent to job");

        // 通知父进程开始创建中间层和脱链孙进程
        {
            let stdin = parent.stdin.as_mut().unwrap();
            writeln!(stdin, "go").unwrap();
            stdin.flush().unwrap();
        }

        let mut reader = BufReader::new(parent.stdout.take().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).expect("read grandchild pid");
        let gc_pid: u32 = line
            .trim()
            .strip_prefix("GC_PID=")
            .expect("expected GC_PID=...")
            .parse()
            .expect("valid pid");
        guard.pids.push(gc_pid);

        // 确认孙进程存活；即使强杀父进程，脱链孙进程依然存活
        assert!(is_process_alive(gc_pid), "孙进程此时应存活");
        let _ = parent.kill();
        let _ = parent.wait();
        std::thread::sleep(Duration::from_millis(150));
        assert!(is_process_alive(gc_pid), "强杀父进程后，脱链孙进程仍应存活");

        // TerminateJobObject 必须把已脱链的孙进程一并清理
        job.terminate().expect("terminate job");
        assert!(
            wait_until(Duration::from_secs(3), || !is_process_alive(gc_pid)),
            "TerminateJobObject 后孙进程（PID {gc_pid}）应已退出"
        );
    }

    #[test]
    fn drop_job_does_not_kill_process() {
        let unique = format!(
            "cosyee-job-drop-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let script = std::env::temp_dir().join(format!("{unique}.mjs"));
        std::fs::write(&script, "setTimeout(() => {}, 30000);\n").unwrap();

        let mut guard = CleanupGuard {
            pids: Vec::new(),
            files: vec![script.clone()],
        };

        let mut child = spawn_node_script(&script);
        let pid = child.id();
        guard.pids.push(pid);

        let job = ServerJob::create().expect("create job");
        job.assign(&child).expect("assign child");
        // 关闭 Job 句柄（模拟客户端退出），不能杀掉服务进程
        drop(job);

        std::thread::sleep(Duration::from_millis(200));
        assert!(is_process_alive(pid), "关闭 Job 句柄后服务进程必须继续存活");

        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn stale_id_does_not_clear_new_job() {
        let unique = format!(
            "cosyee-job-gen-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let script = std::env::temp_dir().join(format!("{unique}.mjs"));
        std::fs::write(&script, "setTimeout(() => {}, 30000);\n").unwrap();

        let mut guard = CleanupGuard {
            pids: Vec::new(),
            files: vec![script.clone()],
        };

        let mut c1 = spawn_node_script(&script);
        let mut c2 = spawn_node_script(&script);
        guard.pids.push(c1.id());
        guard.pids.push(c2.id());

        let id1 = attach_current(&c1).expect("attach c1");
        let id2 = attach_current(&c2).expect("attach c2");
        assert_ne!(id1, id2);

        // 旧实例 id1 退出清理，不得影响新实例 c2
        terminate_and_clear(id1);
        std::thread::sleep(Duration::from_millis(150));
        assert!(is_process_alive(c2.id()), "旧实例清理不得影响新实例");

        // 新实例清理应终止 c2
        assert!(terminate_current(), "应持有当前 job");
        assert!(
            wait_until(Duration::from_secs(3), || !is_process_alive(c2.id())),
            "terminate_current 后 c2 应已退出"
        );
        assert!(!terminate_current(), "再次调用应返回 false");

        let _ = c1.kill();
        let _ = c1.wait();
        let _ = c2.wait();
    }
}
