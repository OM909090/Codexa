use std::path::{Path, PathBuf};

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Settings {
    #[serde(default)]
    pub anthropic_api_key: Option<String>,
    #[serde(default)]
    pub openai_api_key: Option<String>,
    #[serde(default)]
    pub default_model: Option<String>,
    #[serde(default)]
    pub theme: Option<String>,
    #[serde(default)]
    pub font_size: Option<u32>,
    #[serde(default)]
    pub tab_size: Option<u32>,
    #[serde(default)]
    pub word_wrap: Option<bool>,
    #[serde(default)]
    pub completions_enabled: Option<bool>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            anthropic_api_key: None,
            openai_api_key: None,
            default_model: None,
            theme: None,
            font_size: None,
            tab_size: None,
            word_wrap: None,
            completions_enabled: None,
        }
    }
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("anthropic_api_key", &"<redacted>")
            .field("openai_api_key", &"<redacted>")
            .field("default_model", &self.default_model)
            .field("theme", &self.theme)
            .field("font_size", &self.font_size)
            .field("tab_size", &self.tab_size)
            .field("word_wrap", &self.word_wrap)
            .field("completions_enabled", &self.completions_enabled)
            .finish()
    }
}

fn settings_path() -> Result<PathBuf, String> {
    let mut path = dirs::data_dir().ok_or("Could not determine data directory")?;
    path.push("antigravity");
    path.push("settings.json");
    Ok(path)
}

fn corrupt_backup_path(original: &Path) -> PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match original.file_name() {
        Some(name) => original.with_file_name(format!(
            "{}.corrupt.{}",
            name.to_string_lossy(),
            ts
        )),
        None => original.with_extension(format!("json.corrupt.{}", ts)),
    }
}

fn write_atomic(path: &Path, content: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "settings.json".to_string());
    let mut tmp = path.to_path_buf();
    tmp.set_file_name(format!("{}.tmp", file_name));

    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(content)?;
        f.sync_all()?;
    }

    // On Windows, std::fs::rename fails if the destination exists.
    #[cfg(windows)]
    let _ = std::fs::remove_file(path);

    std::fs::rename(&tmp, path)
}

fn restrict_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        if let Err(e) = std::fs::set_permissions(path, perms) {
            log::warn!(
                "Failed to set 0600 permissions on {}: {}",
                path.display(),
                e
            );
        }
    }
    #[cfg(not(unix))]
    {
        // On non-Unix platforms, restrict access is best-effort. A robust
        // Windows implementation would use ACLs (e.g. via the `acl` crate);
        // for now, just log a warning so it shows up in the user's logs.
        log::warn!(
            "Settings file written without strict OS-level access restrictions \
             (non-Unix platform): {}",
            path.display()
        );
    }
}

#[tauri::command]
pub fn read_settings() -> Result<Settings, String> {
    let path = settings_path()?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) => {
            log::error!("Failed to read settings file ({}): {}", path.display(), e);
            return Ok(Settings::default());
        }
    };
    match serde_json::from_str::<Settings>(&content) {
        Ok(s) => Ok(s),
        Err(e) => {
            // File is corrupt or has an unexpected shape. Quarantine it so the
            // user can recover their data, and return defaults so the app
            // keeps working. Do NOT propagate the error.
            log::error!(
                "Settings file is corrupt ({}): {}. Backing up and returning defaults.",
                path.display(),
                e
            );
            let backup = corrupt_backup_path(&path);
            if let Err(rename_err) = std::fs::rename(&path, &backup) {
                log::error!(
                    "Failed to back up corrupt settings to {}: {}",
                    backup.display(),
                    rename_err
                );
            }
            Ok(Settings::default())
        }
    }
}

#[tauri::command]
pub fn write_settings(settings: Settings) -> Result<(), String> {
    let path = settings_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings directory: {}", e))?;
    }
    let content = serde_json::to_string_pretty(&settings)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;
    write_atomic(&path, content.as_bytes())
        .map_err(|e| format!("Failed to write settings: {}", e))?;
    restrict_permissions(&path);
    Ok(())
}
