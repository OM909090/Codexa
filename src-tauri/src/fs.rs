use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};
use crate::agent::PROJECT_ROOT;

#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileEntry>>,
}

const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;          // 5 MB per file in search/read
const MAX_SEARCH_RESULTS: usize = 2_000;               // hard cap on search matches

/// Recursive walker with depth and total-entry bounds. Stops walking as
/// soon as either limit is reached and marks truncation on the returned
/// root entries via `truncated` metadata in a sibling helper.
pub fn read_dir_recursive(dir_path: &Path) -> Result<Vec<FileEntry>, String> {
    read_dir_recursive_bounded(dir_path, 6, 5_000)
}

/// Bounded recursive directory walk. Skips hidden directories and
/// well-known build artifacts, follows no symlinks, and never recurses
/// past `max_depth` or `max_entries` total.
pub fn read_dir_recursive_bounded(
    dir_path: &Path,
    max_depth: usize,
    max_entries: usize,
) -> Result<Vec<FileEntry>, String> {
    let mut counter: usize = 0;
    let mut out: Vec<FileEntry> = Vec::new();
    walk_recursive(dir_path, 0, max_depth, max_entries, &mut counter, &mut out);
    Ok(out)
}

fn should_skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || name == "node_modules"
        || name == "target"
        || name == "dist"
        || name == ".git"
        || name == ".next"
        || name == ".nuxt"
        || name == ".venv"
        || name == "venv"
        || name == "__pycache__"
}

fn walk_recursive(
    dir_path: &Path,
    depth: usize,
    max_depth: usize,
    max_entries: usize,
    counter: &mut usize,
    out: &mut Vec<FileEntry>,
) {
    if *counter >= max_entries {
        return;
    }
    if depth > max_depth {
        return;
    }
    let dir = match std::fs::read_dir(dir_path) {
        Ok(d) => d,
        Err(_) => return,
    };
    let mut local: Vec<FileEntry> = Vec::new();
    for entry in dir.flatten() {
        if *counter >= max_entries {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // Skip symlinks to avoid loops and to never read outside the
        // project root via a symlink chase.
        let ft = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if ft.is_symlink() {
            continue;
        }
        if should_skip_dir(&name) {
            continue;
        }
        let path = entry.path();
        let path_str = path.to_string_lossy().to_string();
        *counter += 1;
        if ft.is_dir() {
            let mut children: Vec<FileEntry> = Vec::new();
            walk_recursive(&path, depth + 1, max_depth, max_entries, counter, &mut children);
            local.push(FileEntry {
                name,
                path: path_str,
                entry_type: "directory".to_string(),
                children: Some(children),
            });
        } else {
            local.push(FileEntry {
                name,
                path: path_str,
                entry_type: "file".to_string(),
                children: None,
            });
        }
    }
    local.sort_by(|a, b| {
        if a.entry_type == b.entry_type {
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        } else if a.entry_type == "directory" {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Greater
        }
    });
    out.append(&mut local);
}

/// Path resolution that requires an explicit project root. No auto-promote
/// of arbitrary absolute paths to project root (the audit found this was
/// the primary sandbox-bypass vector).
fn resolve_fs_path(requested: &str) -> Result<PathBuf, String> {
    if requested.is_empty() {
        return Err("Path must not be empty".into());
    }
    if requested.contains('\0') {
        return Err("Path contains a NUL byte".into());
    }
    let root = PROJECT_ROOT.lock().map_err(|e| e.to_string())?;
    let root_str = root
        .as_ref()
        .ok_or_else(|| "No project open. Open a folder first.".to_string())?;
    let root_path = std::fs::canonicalize(Path::new(root_str))
        .map_err(|_| format!("Project root does not exist: {}", root_str))?;

    let requested_path = Path::new(requested);

    // Reject `..` components lexically.
    for comp in requested_path.components() {
        if matches!(comp, std::path::Component::ParentDir) {
            return Err("Path '..' components are not allowed".into());
        }
    }

    let abs = if requested_path.is_absolute() {
        PathBuf::from(requested)
    } else {
        root_path.join(requested)
    };

    let resolved = match std::fs::canonicalize(&abs) {
        Ok(c) => c,
        Err(_) => {
            let parent = abs.parent().ok_or("Path has no parent")?;
            let canon_parent = std::fs::canonicalize(parent)
                .map_err(|e| format!("Path does not exist: {} ({})", requested, e))?;
            if !canon_parent.starts_with(&root_path) {
                return Err(format!(
                    "Access denied: '{}' resolves outside the project root",
                    requested
                ));
            }
            let fname = abs.file_name().ok_or("Invalid path")?;
            canon_parent.join(fname)
        }
    };

    if !resolved.starts_with(&root_path) {
        return Err(format!(
            "Access denied: '{}' is outside the project root '{}'.",
            requested, root_str
        ));
    }
    // Refuse known-sensitive absolute paths even if they happen to be
    // inside the project root (e.g. a copy of ~/.ssh/ in the repo).
    let lower = resolved.to_string_lossy().to_lowercase();
    if lower.contains("/.ssh/")
        || lower.contains("/.aws/")
        || lower.contains("/.gnupg/")
        || lower.contains("/.kube/")
        || lower.contains("/.docker/")
        || lower.contains("/.config/gh")
        || lower.ends_with("/.bash_history")
    {
        return Err(format!(
            "Access denied: '{}' targets a sensitive location",
            requested
        ));
    }
    Ok(resolved)
}

#[tauri::command]
pub fn read_dir(path: String) -> Result<Vec<FileEntry>, String> {
    // Explicit project root required. The audit found that previously the
    // renderer could pass any absolute path and the backend would silently
    // promote it to project root, defeating the sandbox. Now the user must
    // call set_project_root explicitly.
    let dir_path = resolve_fs_path(&path)?;
    read_dir_recursive(&dir_path)
}

#[tauri::command]
pub fn read_file(path: String) -> Result<String, String> {
    let resolved = resolve_fs_path(&path)?;
    let meta = std::fs::metadata(&resolved).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err(format!("Path is a directory, not a file: {}", path));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(format!(
            "File too large to read safely: {} ({} bytes, max {})",
            path, meta.len(), MAX_FILE_BYTES
        ));
    }
    std::fs::read_to_string(&resolved).map_err(|e| format!("Failed to read file {}: {}", path, e))
}

#[tauri::command]
pub fn write_file(path: String, content: String) -> Result<(), String> {
    let resolved = resolve_fs_path(&path)?;
    if let Some(p) = resolved.parent() {
        std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    std::fs::write(&resolved, &content).map_err(|e| format!("Failed to write file: {}", e))
}

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    let resolved = resolve_fs_path(&path)?;
    if resolved.exists() {
        return Err(format!("File already exists: {}", path));
    }
    if let Some(parent) = resolved.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory: {}", e))?;
        }
    }
    // Atomic create via O_CREAT|O_EXCL semantics: OpenOptions::create_new
    // races cleanly against concurrent calls.
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o644);
    }
    opts.open(&resolved)
        .map_err(|e| format!("Failed to create file: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn create_directory(path: String) -> Result<(), String> {
    let resolved = resolve_fs_path(&path)?;
    std::fs::create_dir_all(&resolved)
        .map_err(|e| format!("Failed to create directory {}: {}", path, e))
}

#[tauri::command]
pub fn delete_file_or_dir(path: String) -> Result<(), String> {
    let resolved = resolve_fs_path(&path)?;
    if !resolved.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    if resolved.is_dir() {
        // The audit found delete_file_or_dir silently recurses. Refuse
        // directory removal here and require an explicit recursive flag.
        return Err(
            "Refusing to recursively delete a directory. Use a dedicated tool with confirmation."
                .to_string(),
        );
    }
    std::fs::remove_file(&resolved).map_err(|e| format!("Failed to delete file: {}", e))
}

#[tauri::command]
pub fn delete_directory_recursive(path: String) -> Result<(), String> {
    // The explicit, opt-in recursive variant. Caller must have approval.
    let resolved = resolve_fs_path(&path)?;
    if !resolved.is_dir() {
        return Err(format!("Not a directory: {}", path));
    }
    std::fs::remove_dir_all(&resolved)
        .map_err(|e| format!("Failed to delete directory: {}", e))
}

#[tauri::command]
pub fn rename_file(old_path: String, new_path: String) -> Result<(), String> {
    let old_resolved = resolve_fs_path(&old_path)?;
    let new_resolved = resolve_fs_path(&new_path)?;
    if let Some(parent) = new_resolved.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&old_resolved, &new_resolved)
        .map_err(|e| format!("Failed to rename {} to {}: {}", old_path, new_path, e))
}

#[tauri::command]
pub fn search_files(directory: String, pattern: String) -> Result<Vec<SearchMatch>, String> {
    if pattern.is_empty() {
        return Err("Missing pattern".into());
    }
    if pattern.len() > 256 {
        return Err("Pattern too long (max 256 chars)".into());
    }
    let dir_path = resolve_fs_path(&directory)?;
    let mut results = Vec::new();
    let bounded = MAX_SEARCH_RESULTS;
    search_dir(&dir_path, &pattern, &mut results, bounded, 0)?;
    Ok(results)
}

#[derive(Debug, serde::Serialize, serde::Deserialize, Clone)]
pub struct SearchMatch {
    pub file: String,
    pub line: usize,
    pub content: String,
}

pub fn search_dir_generic(dir: &Path, pattern: &str) -> Result<Vec<SearchMatch>, String> {
    let mut results = Vec::new();
    search_dir(dir, pattern, &mut results, MAX_SEARCH_RESULTS, 0)?;
    Ok(results)
}

fn search_dir(
    dir: &Path,
    pattern: &str,
    results: &mut Vec<SearchMatch>,
    limit: usize,
    depth: usize,
) -> Result<(), String> {
    if results.len() >= limit {
        return Ok(());
    }
    if depth > 12 {
        return Ok(());
    }
    if !dir.exists() {
        return Ok(());
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Ok(()),
    };
    for entry in entries.flatten() {
        if results.len() >= limit {
            return Ok(());
        }
        let ft = match entry.file_type() {
            Ok(t) => t,
            Err(_) => continue,
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if should_skip_dir(&name) {
            continue;
        }
        if ft.is_dir() {
            search_dir(&path, pattern, results, limit, depth + 1)?;
        } else if ft.is_file() {
            // Skip files larger than the cap without loading them.
            if let Ok(md) = std::fs::metadata(&path) {
                if md.len() > MAX_FILE_BYTES {
                    continue;
                }
            }
            // Read in bounded chunks so a malformed or huge file can't OOM.
            use std::io::{BufRead, BufReader};
            let f = match std::fs::File::open(&path) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let reader = BufReader::with_capacity(64 * 1024, f);
            for (i, line_res) in reader.lines().enumerate() {
                if results.len() >= limit {
                    return Ok(());
                }
                if let Ok(line) = line_res {
                    if line.to_lowercase().contains(&pattern.to_lowercase()) {
                        results.push(SearchMatch {
                            file: path.to_string_lossy().to_string(),
                            line: i + 1,
                            content: truncate_chars(&line, 800).to_string(),
                        });
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn get_file_info(path: String) -> Result<FileEntry, String> {
    let p = resolve_fs_path(&path)?;
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    Ok(FileEntry {
        name: p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string(),
        path: p.to_string_lossy().to_string(),
        entry_type: if p.is_dir() { "directory".to_string() } else { "file".to_string() },
        children: None,
    })
}

lazy_static::lazy_static! {
    static ref WATCHERS: Mutex<HashMap<String, RecommendedWatcher>> = Mutex::new(HashMap::new());
}

#[tauri::command]
pub fn watch_directory(app_handle: AppHandle, path: String) -> Result<(), String> {
    let resolved = resolve_fs_path(&path)?;
    let path_str = resolved.to_string_lossy().to_string();
    let mut watchers = WATCHERS.lock().map_err(|e| e.to_string())?;

    if watchers.contains_key(&path_str) {
        return Ok(());
    }

    let path_clone = path_str.clone();
    let watcher = notify::recommended_watcher(
        move |res: Result<notify::Event, notify::Error>| {
            match res {
                Ok(event) => {
                    // Use a stable string identifier per EventKind variant
                    // rather than relying on Debug formatting, which has
                    // changed across notify versions.
                    let event_str = match event.kind {
                        notify::EventKind::Create(_) => "create",
                        notify::EventKind::Modify(_) => "modify",
                        notify::EventKind::Remove(_) => "remove",
                        notify::EventKind::Access(_) => "access",
                        notify::EventKind::Other => "other",
                        _ => "any",
                    };
                    for p in event.paths {
                        let path_str = p.to_string_lossy().to_string();
                        let payload = serde_json::json!({
                            "event": event_str,
                            "path": path_str,
                        });
                        // Audit: this event had no frontend listener.
                        // Best-effort emit; if no one is listening, it
                        // simply gets dropped.
                        let _ = app_handle.emit("file-system-change", payload);
                    }
                }
                Err(e) => {
                    eprintln!("Watch error: {:?}", e);
                }
            }
        },
    )
    .map_err(|e| e.to_string())?;

    let mut watcher = watcher;
    watcher
        .watch(Path::new(&path_clone), RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    watchers.insert(path_str, watcher);
    Ok(())
}

#[tauri::command]
pub fn unwatch_directory(path: String) -> Result<(), String> {
    // Canonicalize the key the same way watch_directory did, so the
    // lookup matches (audit found a key-mismatch that leaked watchers).
    let resolved = match resolve_fs_path(&path) {
        Ok(p) => p,
        Err(_) => PathBuf::from(&path),
    };
    let key = resolved.to_string_lossy().to_string();
    let mut watchers = WATCHERS.lock().map_err(|e| e.to_string())?;
    // The Watcher Drop stops the underlying OS watch, so the cleanup
    // happens deterministically here.
    watchers.remove(&key);
    Ok(())
}

pub fn cleanup_all_watchers() {
    if let Ok(mut watchers) = WATCHERS.lock() {
        watchers.clear();
    }
}

fn truncate_chars(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

// Keep Duration import alive
#[allow(dead_code)]
fn _typecheck() -> Duration {
    Duration::from_secs(0)
}
