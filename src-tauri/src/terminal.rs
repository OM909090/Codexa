use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use shell_words::split;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use crate::agent::PROJECT_ROOT;

const MAX_PTY_WRITE_BYTES: usize = 64 * 1024;
const MAX_UTF8_RESIDUAL_BYTES: usize = 64 * 1024;
const READ_DEBOUNCE_MS: u64 = 16;
const READ_BUF_SIZE: usize = 4096;
const READ_FLUSH_BYTES: usize = 4096;

lazy_static::lazy_static! {
    /// Allowlisted commands that can be executed via exec_terminal_command.
    /// These are low-risk utilities commonly needed by the agent.
    static ref ALLOWED_TERMINAL_COMMANDS: HashSet<&'static str> = {
        let mut set = HashSet::new();
        // File browsing & system info
        set.insert("ls"); set.insert("cat"); set.insert("head"); set.insert("tail");
        set.insert("echo"); set.insert("pwd"); set.insert("which"); set.insert("whoami");
        set.insert("date"); set.insert("uname"); set.insert("id");
        // File operations
        set.insert("cp"); set.insert("mv"); set.insert("rm"); set.insert("mkdir");
        set.insert("touch"); set.insert("chmod"); set.insert("chown");
        // Package managers
        set.insert("npm"); set.insert("npx"); set.insert("yarn"); set.insert("pnpm");
        set.insert("pip"); set.insert("pip3"); set.insert("cargo"); set.insert("make");
        set.insert("go"); set.insert("apt"); set.insert("apt-get"); set.insert("brew");
        // Tools
        set.insert("git"); set.insert("rg"); set.insert("fd"); set.insert("find");
        set.insert("grep"); set.insert("sed"); set.insert("awk"); set.insert("sort");
        set.insert("wc"); set.insert("diff"); set.insert("curl"); set.insert("wget");
        set.insert("ping"); set.insert("ssh"); set.insert("scp");
        // Test & build
        set.insert("vitest"); set.insert("jest"); set.insert("pytest");
        set.insert("ruff"); set.insert("black"); set.insert("eslint"); set.insert("prettier");
        set.insert("biome"); set.insert("tsc"); set.insert("shellcheck");
        // Docker
        set.insert("docker"); set.insert("docker-compose");
        // Node
        set.insert("node");
        set
    };

    /// Commands that are explicitly BLOCKED regardless of context.
    static ref BLOCKED_COMMANDS: HashSet<&'static str> = {
        let mut set = HashSet::new();
        set.insert("sudo"); set.insert("su"); set.insert("passwd");
        set.insert("dd"); set.insert("mkfs"); set.insert("fdisk"); set.insert("parted");
        set.insert("shutdown"); set.insert("reboot"); set.insert("halt"); set.insert("poweroff");
        set.insert("init"); set.insert("systemctl"); set.insert("service");
        set.insert("kmod"); set.insert("modprobe"); set.insert("insmod"); set.insert("rmmod");
        set.insert("iptables"); set.insert("ufw"); set.insert("firewall-cmd");
        set.insert("mount"); set.insert("umount");
        set
    };
}

#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
pub struct PTerminalSession {
    pub id: String,
    pub name: String,
}

static NEXT_SESSION_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

lazy_static::lazy_static! {
    /// Per-session Arc<Mutex<PtySession>> so individual operations don't serialize
    /// the entire global map.
    static ref PTY_SESSIONS: Mutex<HashMap<String, Arc<Mutex<PtySession>>>> =
        Mutex::new(HashMap::new());
}

pub struct PtySession {
    pub id: String,
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub child: Box<dyn Child + Send>,
    pub stop: Arc<AtomicBool>,
}

#[tauri::command]
pub fn spawn_terminal() -> Result<PTerminalSession, String> {
    let id = NEXT_SESSION_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(PTerminalSession {
        id: format!("term-{}", id),
        name: format!("Terminal {}", id),
    })
}

fn validate_terminal_cwd(cwd: &str) -> Result<std::path::PathBuf, String> {
    let root = PROJECT_ROOT.lock().map_err(|e| e.to_string())?;

    // If no project root is set, allow any valid directory (default to cwd or home)
    if root.as_ref().is_none() {
        let resolved = if Path::new(cwd).is_absolute() {
            std::path::PathBuf::from(cwd)
        } else {
            std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("/")).join(cwd)
        };
        if resolved.exists() && resolved.is_dir() {
            return Ok(resolved);
        }
        // If directory doesn't exist yet, return the path anyway and let the caller handle it
        return Ok(resolved);
    }

    let root_str = root.as_ref().unwrap();
    let root_path = Path::new(root_str);

    let resolved = if Path::new(cwd).is_absolute() {
        std::fs::canonicalize(cwd).map_err(|e| format!("Invalid CWD: {}", e))?
    } else {
        let joined = root_path.join(cwd);
        std::fs::canonicalize(&joined).unwrap_or_else(|_| {
            if let Some(parent) = joined.parent() {
                if let Ok(parent_canon) = std::fs::canonicalize(parent) {
                    if let Some(filename) = joined.file_name() {
                        return parent_canon.join(filename);
                    }
                }
            }
            joined
        })
    };

    if !resolved.starts_with(root_path) {
        return Err(format!(
            "Access denied: '{}' is outside the project root '{}'.",
            cwd, root_str
        ));
    }
    Ok(resolved)
}

fn validate_exec_command(command: &str) -> Result<(), String> {
    if command.contains('\n') || command.contains('\r') {
        return Err("Newlines are not allowed in commands".into());
    }
    if command.contains('`') {
        return Err("Backtick command substitution is not allowed".into());
    }
    if command.contains("$(") {
        return Err("Command substitution $(...) is not allowed".into());
    }
    if command.contains("<(") || command.contains(">(") {
        return Err("Process substitution is not allowed".into());
    }

    let argv = split(command).map_err(|e| format!("Invalid command syntax: {}", e))?;
    if argv.is_empty() {
        return Err("Empty command".into());
    }

    for arg in &argv {
        if arg.contains('>') || arg.contains('<') {
            return Err("Redirections are not allowed".into());
        }
        if arg.contains('{') || arg.contains('}') {
            return Err("Brace expansion is not allowed".into());
        }
    }

    let cmd_name = argv[0]
        .rsplit('/')
        .next()
        .unwrap_or_else(|| argv[0].as_str());

    if BLOCKED_COMMANDS.contains(cmd_name) {
        return Err(format!("Command '{}' is blocked for security reasons", cmd_name));
    }
    if !ALLOWED_TERMINAL_COMMANDS.contains(cmd_name) {
        return Err(format!("Command '{}' is not in the allowed list", cmd_name));
    }
    Ok(())
}

#[tauri::command]
pub async fn exec_terminal_command(
    _id: String,
    command: String,
    cwd: String,
) -> Result<String, String> {
    let resolved_cwd = validate_terminal_cwd(&cwd)?;

    if command.trim().is_empty() {
        return Err("Empty command".into());
    }

    validate_exec_command(&command)?;

    let argv = split(&command).map_err(|e| format!("Invalid command syntax: {}", e))?;
    if argv.is_empty() {
        return Err("Empty command".into());
    }

    let output = tokio::task::spawn_blocking(move || -> Result<std::process::Output, String> {
        Command::new(&argv[0])
            .args(&argv[1..])
            .current_dir(&resolved_cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("Failed to execute command: {}", e))
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))??;

    let mut result = String::new();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stdout.is_empty() {
        result.push_str(&stdout);
    }
    if !stderr.is_empty() {
        if !result.is_empty() && !result.ends_with('\n') {
            result.push('\n');
        }
        result.push_str(&stderr);
    }
    Ok(result)
}

#[tauri::command]
pub async fn pty_create(
    app_handle: AppHandle,
    _id: String,
    cwd: String,
) -> Result<String, String> {
    let resolved_cwd = validate_terminal_cwd(&cwd)?;
    let cwd_str = resolved_cwd.to_str().unwrap_or("/").to_string();

    // Server-side session ID — ignore anything the client supplied.
    let id = format!("pty-{}", NEXT_SESSION_ID.fetch_add(1, Ordering::SeqCst));
    let id_for_session = id.clone();

    // Open PTY + spawn child in spawn_blocking to avoid stalling the IPC runtime.
    let setup = tokio::task::spawn_blocking(
        move || -> Result<
            (
                Box<dyn MasterPty + Send>,
                Box<dyn Write + Send>,
                Box<dyn Child + Send>,
                Box<dyn Read + Send>,
            ),
            String,
        > {
            let pty_system = native_pty_system();
            let pair = pty_system
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| e.to_string())?;

            let mut cmd = if cfg!(target_os = "windows") {
                CommandBuilder::new("powershell.exe")
            } else {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "bash".to_string());
                CommandBuilder::new(shell)
            };
            cmd.cwd(&cwd_str);

            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|e| e.to_string())?;
            let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
            let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
            Ok((pair.master, writer, child, reader))
        },
    )
    .await
    .map_err(|e| format!("Task join error: {}", e))??;

    let (master, writer, child, reader) = setup;

    let stop = Arc::new(AtomicBool::new(false));
    let session = Arc::new(Mutex::new(PtySession {
        id: id.clone(),
        master,
        writer,
        child,
        stop: stop.clone(),
    }));

    {
        let mut sessions = PTY_SESSIONS.lock().map_err(|e| e.to_string())?;
        sessions.insert(id.clone(), session);
    }

    let app_for_reader = app_handle.clone();
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; READ_BUF_SIZE];
        let mut residual: Vec<u8> = Vec::new();
        let mut pending: Vec<u8> = Vec::new();
        let mut last_emit = Instant::now();

        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }

            match reader.read(&mut buf) {
                Ok(0) => {
                    // Flush any pending output first so the renderer sees everything
                    // the child wrote before exiting.
                    if !pending.is_empty() || !residual.is_empty() {
                        let mut combined = std::mem::take(&mut residual);
                        combined.append(&mut pending);
                        match std::str::from_utf8(&combined) {
                            Ok(s) => {
                                let _ = app_for_reader.emit(
                                    "pty-output",
                                    serde_json::json!({
                                        "id": &id_for_session,
                                        "data": s,
                                    }),
                                );
                            }
                            Err(e) => {
                                let valid_up_to = e.valid_up_to();
                                if valid_up_to > 0 {
                                    if let Ok(s) = std::str::from_utf8(&combined[..valid_up_to]) {
                                        let _ = app_for_reader.emit(
                                            "pty-output",
                                            serde_json::json!({
                                                "id": &id_for_session,
                                                "data": s,
                                            }),
                                        );
                                    }
                                }
                            }
                        }
                    }

                    // Look up the exit code now that the child has closed its slave fd.
                    let exit_code: i32 = {
                        let sessions = PTY_SESSIONS
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        sessions
                            .get(&id_for_session)
                            .and_then(|arc| arc.lock().ok())
                            .and_then(|mut s| s.child.try_wait().ok().flatten())
                            .map(|st| st.exit_code() as i32)
                            .unwrap_or(-1)
                    };

                    let _ = app_for_reader.emit(
                        "pty-exit",
                        serde_json::json!({
                            "id": &id_for_session,
                            "code": exit_code,
                        }),
                    );
                    break;
                }
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => {
                    eprintln!("PTY read error for {}: {}", id_for_session, e);
                    break;
                }
            }

            // Coalesce: emit either every 16ms, or as soon as the buffer is "full".
            let elapsed = last_emit.elapsed();
            let should_emit = !pending.is_empty()
                && (elapsed >= Duration::from_millis(READ_DEBOUNCE_MS)
                    || pending.len() >= READ_FLUSH_BYTES);

            if should_emit {
                let mut combined = std::mem::take(&mut residual);
                combined.append(&mut pending);
                match std::str::from_utf8(&combined) {
                    Ok(s) => {
                        let _ = app_for_reader.emit(
                            "pty-output",
                            serde_json::json!({
                                "id": &id_for_session,
                                "data": s,
                            }),
                        );
                    }
                    Err(e) => {
                        let valid_up_to = e.valid_up_to();
                        if valid_up_to > 0 {
                            if let Ok(s) = std::str::from_utf8(&combined[..valid_up_to]) {
                                let _ = app_for_reader.emit(
                                    "pty-output",
                                    serde_json::json!({
                                        "id": &id_for_session,
                                        "data": s,
                                    }),
                                );
                            }
                        }
                        // Stash the trailing bytes for the next read so we don't
                        // corrupt multi-byte UTF-8 sequences split across reads.
                        let remaining = combined.len() - valid_up_to;
                        if remaining > 0 {
                            residual = combined[valid_up_to..].to_vec();
                            // Bound the accumulator so a chatty / binary stream
                            // can't OOM us.
                            if residual.len() > MAX_UTF8_RESIDUAL_BYTES {
                                let drop = residual.len() - MAX_UTF8_RESIDUAL_BYTES;
                                residual.drain(..drop);
                            }
                        }
                    }
                }
                last_emit = Instant::now();
            }
        }

        // Final drain of any partial UTF-8 we were holding.
        if !residual.is_empty() {
            let _ = app_for_reader.emit(
                "pty-output",
                serde_json::json!({
                    "id": &id_for_session,
                    "data": String::from_utf8_lossy(&residual),
                }),
            );
        }

        if let Ok(mut sessions) = PTY_SESSIONS.lock() {
            sessions.remove(&id_for_session);
        }
    });

    Ok(id)
}

#[tauri::command]
pub async fn pty_write(id: String, data: String) -> Result<(), String> {
    if data.len() > MAX_PTY_WRITE_BYTES {
        return Err(format!(
            "PTY write too large: {} bytes (max {})",
            data.len(),
            MAX_PTY_WRITE_BYTES
        ));
    }

    let session_arc = {
        let sessions = PTY_SESSIONS.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&id)
            .cloned()
            .ok_or_else(|| "PTY session not found".to_string())?
    };

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let mut session = session_arc.lock().map_err(|e| e.to_string())?;
        session
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| e.to_string())?;
        session.writer.flush().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn pty_resize(id: String, cols: u16, rows: u16) -> Result<(), String> {
    let session_arc = {
        let sessions = PTY_SESSIONS.lock().map_err(|e| e.to_string())?;
        sessions
            .get(&id)
            .cloned()
            .ok_or_else(|| "PTY session not found".to_string())?
    };

    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let session = session_arc.lock().map_err(|e| e.to_string())?;
        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
pub async fn pty_kill(id: String) -> Result<(), String> {
    let session_arc = {
        let mut sessions = PTY_SESSIONS.lock().map_err(|e| e.to_string())?;
        sessions.remove(&id)
    };

    if let Some(session_arc) = session_arc {
        // Flip the stop flag first so the reader thread stops looping as soon
        // as its current read() unblocks.
        {
            let session = session_arc.lock().map_err(|e| e.to_string())?;
            session.stop.store(true, Ordering::SeqCst);
        }

        let to_kill = session_arc.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let mut session = to_kill.lock().map_err(|e| e.to_string())?;
            let _ = session.child.kill();
            let _ = session.child.try_wait();
            Ok(())
        })
        .await
        .map_err(|e| format!("Task join error: {}", e))??;
    }

    Ok(())
}

pub fn cleanup_all_pty() {
    if let Ok(mut sessions) = PTY_SESSIONS.lock() {
        for (_, session_arc) in sessions.drain() {
            if let Ok(mut session) = session_arc.lock() {
                session.stop.store(true, Ordering::SeqCst);
                let _ = session.child.kill();
                let _ = session.child.try_wait();
            }
        }
    }
}
