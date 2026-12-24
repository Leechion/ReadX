//! The agent runs in a child process that speaks the protocol over its pipes.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::thread;

/// Anything the core can hand a command line to. The core does not know what is behind it.
pub trait AgentBackend: Send {
    fn send(&mut self, line: &str) -> io::Result<()>;
}

/// The bridge's argument for Private mode, followed by the app.
pub const PRIVATE_APP: &str = "--private-app";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

pub struct ProcessBackend {
    child: Child,
    stdin: ChildStdin,
}

/// An interpreter and the flags it always runs with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Python {
    pub program: PathBuf,
    pub flags: &'static [&'static str],
}

/// The bundled runtime sits inside a signed app: it must not write bytecode there, nor pick up
/// packages from the user's site directory or `PYTHON*` variables.
const RUNTIME_FLAGS: &[&str] = &["-B", "-s", "-E"];

/// The Python next to the bridge: a checkout's virtual environment, else the runtime the installer bundles.
pub fn python(bridge_dir: &Path, windows: bool) -> Python {
    let venv = bridge_dir.join(".venv");
    let runtime = bridge_dir.join("runtime");
    let (program, flags) = match (venv.is_dir(), windows) {
        (true, true) => (venv.join("Scripts").join("python.exe"), &[][..]),
        (true, false) => (venv.join("bin").join("python"), &[][..]),
        (false, true) => (runtime.join("python.exe"), RUNTIME_FLAGS),
        (false, false) => (runtime.join("bin").join("python3"), RUNTIME_FLAGS),
    };
    Python { program, flags }
}

impl Invocation {
    /// How to start the Python bridge that lives in `bridge_dir`.
    pub fn bridge(bridge_dir: &Path, fake: bool, windows: bool) -> Self {
        Self::python_module(bridge_dir, "openskydive_bridge", fake.then(|| "--fake".into()), windows)
    }

    /// How to start the MCP server that lives in `bridge_dir`, passing it `arguments`.
    pub fn mcp_server(bridge_dir: &Path, arguments: &[String], windows: bool) -> Self {
        Self::python_module(bridge_dir, "openskydive_bridge.mcp_server", arguments.iter().cloned(), windows)
    }

    /// The one app the bridge is started for in Private mode; none when it may see every app.
    pub fn shared_app(&self) -> Option<&str> {
        let at = self.args.iter().position(|arg| arg == PRIVATE_APP)?;
        self.args.get(at + 1).map(String::as_str)
    }

    /// How to run the setup check's probe in `bridge_dir`, pinging the model when `ping`.
    pub fn doctor(bridge_dir: &Path, ping: bool, windows: bool) -> Self {
        Self::python_module(bridge_dir, "openskydive_bridge.doctor", ping.then(|| "--ping".into()), windows)
    }

    /// How to check the speech models cloud voice needs, or fetch the missing ones when `download`.
    pub fn voice_models(bridge_dir: &Path, download: bool, windows: bool) -> Self {
        let arguments = download.then(|| "--download".into());
        Self::python_module(bridge_dir, "openskydive_bridge.voice_models", arguments, windows)
    }

    /// How to open one session with a cloud voice and close it.
    pub fn voice_check(bridge_dir: &Path, provider: &str, windows: bool) -> Self {
        Self::python_module(bridge_dir, "openskydive_bridge.voice_check", [provider.into()], windows)
    }

    // `-m` puts the working directory on the import path: that is how the bundled runtime finds the bridge.
    fn python_module(
        bridge_dir: &Path,
        module: &str,
        arguments: impl IntoIterator<Item = String>,
        windows: bool,
    ) -> Self {
        let Python { program, flags } = python(bridge_dir, windows);
        let mut args: Vec<String> = flags.iter().map(|flag| flag.to_string()).collect();
        args.extend(["-m".to_string(), module.to_string()]);
        args.extend(arguments);
        Self {
            program,
            args,
            cwd: bridge_dir.to_path_buf(),
            env: vec![],
        }
    }

    pub(crate) fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command
            .args(&self.args)
            .current_dir(&self.cwd)
            .envs(self.env.iter().cloned());
        command
    }
}

/// Runs `invocation` on this process's stdin, stdout and stderr, and returns how it ended.
/// On Unix it replaces this process, so it returns only when it could not start.
#[cfg(unix)]
pub fn hand_over(invocation: &Invocation) -> io::Result<ExitStatus> {
    use std::os::unix::process::CommandExt;
    Err(invocation.command().exec())
}

#[cfg(windows)]
pub fn hand_over(invocation: &Invocation) -> io::Result<ExitStatus> {
    use std::os::windows::process::CommandExt;
    // ponytail: the child outlives a killed parent until its stdin closes; a kill-on-close job object would end it at once.
    invocation.command().creation_flags(CREATE_NO_WINDOW).status()
}

/// Hands each non-blank line of `reader` to `on_line`, then calls `on_end` once the stream closes.
pub fn pump(reader: impl Read, on_line: impl Fn(String), on_end: impl FnOnce()) {
    for line in BufReader::new(reader).lines().map_while(Result::ok) {
        if !line.trim().is_empty() {
            on_line(line);
        }
    }
    on_end();
}

impl ProcessBackend {
    pub fn spawn(
        invocation: &Invocation,
        on_line: impl Fn(String) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> io::Result<Self> {
        let mut command = invocation.command();
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        own_process_group(&mut command);
        let mut child = command.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("the bridge has no input pipe"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("the bridge has no output pipe"))?;
        thread::spawn(move || pump(stdout, on_line, on_exit));
        Ok(Self { child, stdin })
    }
}

impl AgentBackend for ProcessBackend {
    fn send(&mut self, line: &str) -> io::Result<()> {
        writeln!(self.stdin, "{line}")?;
        self.stdin.flush()
    }
}

impl Drop for ProcessBackend {
    fn drop(&mut self) {
        kill_tree(&mut self.child);
        let _ = self.child.wait();
    }
}

/// The bridge leads its own group, so it and every helper it starts can be ended together.
/// On Windows it also gets no console window, which would take the foreground from the person's app.
#[cfg(unix)]
fn own_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

// A console program started by a GUI program gets a console window of its own unless this flag is set.
#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
fn own_process_group(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(unix)]
fn kill_tree(child: &mut Child) {
    // SAFETY: signals the process group this backend created; a stale id makes the call fail harmlessly.
    unsafe {
        libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
    }
    let _ = child.kill();
}

#[cfg(windows)]
fn kill_tree(child: &mut Child) {
    use std::os::windows::process::CommandExt;
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let _ = child.kill();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Mutex};
    use std::time::Duration;

    const WAIT: Duration = Duration::from_secs(5);

    fn checkout() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".venv")).unwrap();
        dir
    }

    #[test]
    fn a_checkout_runs_the_bridge_from_its_virtual_environment() {
        let dir = checkout();
        let invocation = Invocation::bridge(dir.path(), false, false);
        assert_eq!(invocation.program, dir.path().join(".venv/bin/python"));
        assert_eq!(invocation.args, ["-m", "openskydive_bridge"]);
        assert_eq!(invocation.cwd, dir.path());
        assert_eq!(
            python(dir.path(), true).program,
            dir.path().join(".venv").join("Scripts").join("python.exe")
        );
    }

    #[test]
    fn an_installed_app_runs_the_bridge_from_its_bundled_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let invocation = Invocation::bridge(dir.path(), false, false);
        assert_eq!(invocation.program, dir.path().join("runtime/bin/python3"));
        assert_eq!(
            python(dir.path(), true).program,
            dir.path().join("runtime").join("python.exe")
        );
    }

    #[test]
    fn the_bundled_runtime_ignores_the_user_environment_and_writes_no_bytecode() {
        let dir = tempfile::tempdir().unwrap();
        let invocation = Invocation::bridge(dir.path(), false, false);
        assert_eq!(invocation.args, ["-B", "-s", "-E", "-m", "openskydive_bridge"]);
    }

    #[test]
    fn the_scripted_agent_is_asked_for_with_a_flag() {
        let dir = checkout();
        let invocation = Invocation::bridge(dir.path(), true, false);
        assert_eq!(invocation.args, ["-m", "openskydive_bridge", "--fake"]);
    }

    #[test]
    fn the_mcp_server_runs_in_the_bridge_folder_with_the_bridges_python_and_the_callers_arguments() {
        let dir = tempfile::tempdir().unwrap();
        let invocation = Invocation::mcp_server(dir.path(), &["--tools".into(), "drive".into()], false);
        assert_eq!(invocation.program, dir.path().join("runtime/bin/python3"));
        assert_eq!(
            invocation.args,
            ["-B", "-s", "-E", "-m", "openskydive_bridge.mcp_server", "--tools", "drive"]
        );
        assert_eq!(invocation.cwd, dir.path());
        assert_eq!(
            Invocation::mcp_server(checkout().path(), &[], true).args,
            ["-m", "openskydive_bridge.mcp_server"]
        );
    }

    #[test]
    fn pump_delivers_each_line_then_says_the_stream_ended() {
        let (tx, rx) = mpsc::channel();
        let done = tx.clone();
        pump(
            "one\ntwo\n".as_bytes(),
            move |line| tx.send(line).unwrap(),
            move || done.send("<end>".into()).unwrap(),
        );
        assert_eq!(rx.iter().take(3).collect::<Vec<_>>(), ["one", "two", "<end>"]);
    }

    #[test]
    fn pump_skips_blank_lines() {
        let (tx, rx) = mpsc::channel();
        pump("one\n\n  \ntwo\n".as_bytes(), move |line| tx.send(line).unwrap(), || {});
        assert_eq!(rx.iter().collect::<Vec<_>>(), ["one", "two"]);
    }

    #[cfg(unix)]
    fn shell(script: &str) -> Invocation {
        Invocation {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: "/".into(),
            env: vec![],
        }
    }

    #[cfg(unix)]
    #[test]
    fn lines_sent_reach_the_process_and_its_lines_come_back() {
        let (tx, rx) = mpsc::channel();
        let mut backend = ProcessBackend::spawn(&shell("cat"), move |line| tx.send(line).unwrap(), || {}).unwrap();
        backend.send(r#"{"type":"stop"}"#).unwrap();
        assert_eq!(rx.recv_timeout(WAIT).unwrap(), r#"{"type":"stop"}"#);
    }

    #[cfg(unix)]
    #[test]
    fn the_exit_of_the_process_is_reported() {
        let (tx, rx) = mpsc::channel();
        let _backend = ProcessBackend::spawn(&shell("exit 3"), |_| {}, move || tx.send(()).unwrap()).unwrap();
        assert!(rx.recv_timeout(WAIT).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn the_process_sees_the_environment_it_was_given() {
        let (tx, rx) = mpsc::channel();
        let mut invocation = shell("echo $OPENSKYDIVE_MODEL");
        invocation.env.push(("OPENSKYDIVE_MODEL".into(), "some/model".into()));
        let _backend = ProcessBackend::spawn(&invocation, move |line| tx.send(line).unwrap(), || {}).unwrap();
        assert_eq!(rx.recv_timeout(WAIT).unwrap(), "some/model");
    }

    #[cfg(unix)]
    #[test]
    fn dropping_the_backend_ends_the_process() {
        let (tx, rx) = mpsc::channel();
        let backend = ProcessBackend::spawn(&shell("sleep 30"), |_| {}, move || tx.send(()).unwrap()).unwrap();
        drop(backend);
        assert!(rx.recv_timeout(WAIT).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn dropping_the_backend_also_ends_what_the_process_started() {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let script = "sleep 30 & echo $!; wait";
        let backend = ProcessBackend::spawn(
            &shell(script),
            move |line| tx.lock().unwrap().send(line).unwrap(),
            || {},
        )
        .unwrap();
        let pid = rx.recv_timeout(WAIT).unwrap();
        drop(backend);
        std::thread::sleep(Duration::from_millis(200));
        let alive = Command::new("kill").args(["-0", &pid]).status().unwrap().success();
        assert!(!alive, "the helper {pid} outlived the bridge");
    }

    #[test]
    fn a_program_that_does_not_exist_is_an_error() {
        let invocation = Invocation {
            program: "/no/such/program".into(),
            args: vec![],
            cwd: ".".into(),
            env: vec![],
        };
        assert!(ProcessBackend::spawn(&invocation, |_| {}, || {}).is_err());
    }
}
