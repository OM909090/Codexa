use lazy_static::lazy_static;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;
use tauri::{
    webview::WebviewBuilder, AppHandle, LogicalPosition, LogicalSize, Manager, Runtime,
    WebviewUrl, Window,
};
use tokio::sync::oneshot;

const WEBVIEW_LABEL: &str = "embedded-browser";
const PARENT_WINDOW: &str = "main";
const MAX_COORD: f64 = 100_000.0;
const MAX_DIM: f64 = 16_384.0;
const MIN_DIM: f64 = 100.0;
const EVAL_TIMEOUT: Duration = Duration::from_secs(30);

lazy_static! {
    static ref STATE: Mutex<BrowserPanelState> = Mutex::new(BrowserPanelState::default());
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserPanelState {
    pub exists: bool,
    pub url: String,
    pub last_error: Option<String>,
}

/// Acquire the STATE lock in a poison-safe way. If a previous holder panicked,
/// the data inside the mutex is still valid — we extract it and continue
/// rather than permanently disabling the embedded browser.
fn lock_state() -> MutexGuard<'static, BrowserPanelState> {
    match STATE.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn set_state(exists: bool, url: Option<String>, err: Option<String>) {
    let mut s = lock_state();
    s.exists = exists;
    if let Some(u) = url {
        s.url = u;
    }
    s.last_error = err;
}

// ── Project-scoped data directory ───────────────────────────────────────────

fn base_data_dir() -> std::path::PathBuf {
    if let Some(d) = dirs::data_local_dir() {
        d.join("Antigravity").join("browser-data")
    } else {
        std::env::temp_dir().join("antigravity-browser-data")
    }
}

/// Stable FNV-1a 64-bit hash. We do NOT use `std::collections::hash_map::DefaultHasher`
/// because its seed is randomized per-process — that would scatter project
/// data across runs.
fn stable_hash(s: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in s.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn sanitize_for_path(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

fn project_data_dir(project: Option<&str>) -> std::path::PathBuf {
    let key = match project {
        Some(p) if !p.is_empty() => {
            let safe = sanitize_for_path(p);
            let h = stable_hash(p);
            format!("{}-{:016x}", safe, h)
        }
        _ => "default".to_string(),
    };
    base_data_dir().join(key)
}

// ── URL validation ──────────────────────────────────────────────────────────

/// Strip leading/trailing whitespace, BOM, NUL bytes, and other control chars
/// from a URL. Without this, a URL like "  javascript:alert(1)" or a string
/// starting with a BOM would slip past the scheme check.
fn strip_dangerous_chars(s: &str) -> String {
    s.trim()
        .chars()
        .filter(|c| !c.is_control() && *c != '\u{0}' && *c != '\u{FEFF}')
        .collect()
}

fn is_private_host(host: &str) -> bool {
    let h = host.to_lowercase();
    let blocked_hosts = [
        "localhost",
        "127.0.0.1",
        "0.0.0.0",
        "::1",
        "::",
        "0",
        "0x7f000001",
        "0177.0.0.1",
        "127.1",
        "2130706433",
        "[::1]",
        "[::]",
        "[::ffff:127.0.0.1]",
    ];
    if blocked_hosts.iter().any(|b| h == *b) {
        return true;
    }
    // Strip brackets for IPv6 literal parsing.
    let unbracket = h.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = unbracket.parse::<std::net::IpAddr>() {
        match ip {
            std::net::IpAddr::V4(v4) => {
                if v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                {
                    return true;
                }
                let o = v4.octets();
                if o[0] == 0 || o[0] >= 240 {
                    return true;
                }
                if o[0] == 10 {
                    return true;
                }
                if o[0] == 172 && (16..=31).contains(&o[1]) {
                    return true;
                }
                if o[0] == 192 && o[1] == 168 {
                    return true;
                }
                if o[0] == 169 && o[1] == 254 {
                    return true;
                }
                if o[0] == 100 && (64..=127).contains(&o[1]) {
                    return true; // CGNAT
                }
            }
            std::net::IpAddr::V6(v6) => {
                if v6.is_loopback() || v6.is_unspecified() {
                    return true;
                }
                let seg = v6.segments();
                if seg[0] == 0xfe80 {
                    return true; // link-local
                }
                if seg[0] >= 0xfc00 && seg[0] <= 0xfdff {
                    return true; // unique-local
                }
                if seg[0] == 0
                    && seg[1] == 0
                    && seg[2] == 0
                    && seg[3] == 0
                    && seg[4] == 0
                    && (seg[5] == 0xffff || seg[5] == 0)
                {
                    return true; // IPv4-mapped
                }
            }
        }
    }
    false
}

fn sanitize_url(url: &str) -> Result<String, String> {
    let cleaned = strip_dangerous_chars(url);
    if cleaned.is_empty() {
        return Err("URL is empty".to_string());
    }
    let lower = cleaned.to_lowercase();
    let dangerous = [
        "javascript:",
        "vbscript:",
        "data:",
        "file:",
        "view-source:",
        "about:",
        "chrome:",
        "chrome-extension:",
    ];
    for d in &dangerous {
        if lower.starts_with(d) {
            return Err(format!("Blocked URL scheme: {}", d));
        }
    }
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        // Treat as bare host (e.g. "example.com/path")
        let candidate = format!("https://{}", cleaned);
        validate_url_host(&candidate)?;
        return Ok(candidate);
    }
    validate_url_host(&cleaned)?;
    Ok(cleaned)
}

fn validate_url_host(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    let host = parsed.host_str().unwrap_or("").to_string();
    if host.is_empty() {
        return Err("URL has no host".to_string());
    }
    if is_private_host(&host) {
        return Err(format!(
            "Blocked: {} is a private/internal address",
            host
        ));
    }
    Ok(())
}

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

fn validate_coords(x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err(format!(
            "Coordinates must be finite numbers, got ({}, {})",
            x, y
        ));
    }
    if x < 0.0 || y < 0.0 {
        return Err(format!(
            "Coordinates must be non-negative, got ({}, {})",
            x, y
        ));
    }
    if x > MAX_COORD || y > MAX_COORD {
        return Err(format!("Coordinates out of range: ({}, {})", x, y));
    }
    Ok(())
}

fn validate_bounds<R: Runtime>(
    parent: &Window<R>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(f64, f64, f64, f64), String> {
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
        return Err(format!(
            "Bounds must be finite numbers, got x={}, y={}, w={}, h={}",
            x, y, w, h
        ));
    }
    if w < MIN_DIM || h < MIN_DIM {
        return Err(format!(
            "Bounds too small: {}x{} (min {}x{})",
            w, h, MIN_DIM, MIN_DIM
        ));
    }
    if w > MAX_DIM || h > MAX_DIM {
        return Err(format!(
            "Bounds too large: {}x{} (max {}x{})",
            w, h, MAX_DIM, MAX_DIM
        ));
    }
    if x < -MAX_DIM || y < -MAX_DIM {
        return Err(format!(
            "Position too far out of bounds: ({}, {})",
            x, y
        ));
    }
    let parent_size = parent
        .inner_size()
        .map_err(|e| format!("Failed to read parent size: {}", e))?;
    let pw = parent_size.width as f64;
    let ph = parent_size.height as f64;
    // Allow a small tolerance for the physical/logical unit difference.
    if x > pw + 256.0 || y > ph + 256.0 {
        return Err(format!(
            "Position ({}, {}) is outside parent window ({}x{})",
            x, y, pw, ph
        ));
    }
    Ok((x, y, w, h))
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn embedded_browser_show<R: Runtime>(
    app: AppHandle<R>,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    project: Option<String>,
) -> Result<(), String> {
    let safe_url = sanitize_url(&url)?;

    // Find parent window first so we can validate bounds against its size.
    let parent = app
        .get_window(PARENT_WINDOW)
        .ok_or_else(|| format!("Parent window '{}' not found", PARENT_WINDOW))?;
    let (_x, _y, w, h) = validate_bounds(&parent, x, y, width, height)?;

    // If webview already exists: just navigate + reposition.
    if let Some(webview) = app.webviews().get(WEBVIEW_LABEL).cloned() {
        webview
            .set_position(LogicalPosition::new(_x, _y))
            .map_err(|e| format!("set_position failed: {}", e))?;
        webview
            .set_size(LogicalSize::new(w, h))
            .map_err(|e| format!("set_size failed: {}", e))?;
        let _ = webview.show();
        let url_owned = safe_url.clone();
        webview
            .navigate(url_owned.parse().map_err(|e| format!("Invalid URL: {}", e))?)
            .map_err(|e| format!("navigate failed: {}", e))?;
        set_state(true, Some(safe_url), None);
        return Ok(());
    }

    let dd = project_data_dir(project.as_deref());
    let _ = std::fs::create_dir_all(&dd);

    let parsed_url = safe_url
        .parse()
        .map_err(|e| format!("Invalid URL: {}", e))?;

    let builder = WebviewBuilder::new(WEBVIEW_LABEL, WebviewUrl::External(parsed_url))
        .data_directory(dd)
        .auto_resize();

    parent
        .add_child(builder, LogicalPosition::new(_x, _y), LogicalSize::new(w, h))
        .map_err(|e| format!("add_child failed: {}", e))?;

    set_state(true, Some(safe_url), None);
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_hide<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if let Some(webview) = app.webviews().get(WEBVIEW_LABEL).cloned() {
        let _ = webview.hide();
    }
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_destroy<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if app.webviews().contains_key(WEBVIEW_LABEL) {
        // Best-effort: clear all session state (cookies, storage, IDB) before
        // closing so a future show() in a different project does not inherit
        // this user's logged-in sessions.
        let clear_js = r#"(() => {
            try { localStorage.clear(); } catch(e) {}
            try { sessionStorage.clear(); } catch(e) {}
            try {
                const host = location.hostname;
                const parts = document.cookie ? document.cookie.split(';') : [];
                for (const c of parts) {
                    const eq = c.indexOf('=');
                    const name = (eq > -1 ? c.substring(0, eq) : c).trim();
                    if (!name) continue;
                    const exp = 'expires=Thu, 01 Jan 1970 00:00:00 GMT';
                    document.cookie = name + '=;' + exp + ';path=/';
                    if (host) {
                        document.cookie = name + '=;' + exp + ';path=/;domain=' + host;
                    }
                }
            } catch(e) {}
            try {
                if (window.indexedDB && indexedDB.databases) {
                    indexedDB.databases().then(dbs => {
                        for (const db of dbs) {
                            try { indexedDB.deleteDatabase(db.name); } catch(e) {}
                        }
                    }).catch(() => {});
                }
            } catch(e) {}
            return 'cleared';
        })()"#;
        let _ = eval_with_result(&app, clear_js).await;

        let webview = app
            .webviews()
            .get(WEBVIEW_LABEL)
            .cloned()
            .ok_or_else(|| "Embedded browser vanished during destroy".to_string())?;
        let _ = webview.close();
    }
    set_state(false, None, None);
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_set_bounds<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let webview = app
        .webviews()
        .get(WEBVIEW_LABEL)
        .cloned()
        .ok_or_else(|| "Embedded browser not initialized".to_string())?;
    let parent = app
        .get_window(PARENT_WINDOW)
        .ok_or_else(|| format!("Parent window '{}' not found", PARENT_WINDOW))?;
    let (vx, vy, vw, vh) = validate_bounds(&parent, x, y, width, height)?;
    webview
        .set_position(LogicalPosition::new(vx, vy))
        .map_err(|e| format!("set_position failed: {}", e))?;
    webview
        .set_size(LogicalSize::new(vw, vh))
        .map_err(|e| format!("set_size failed: {}", e))?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_status<R: Runtime>(
    _app: AppHandle<R>,
) -> Result<BrowserPanelState, String> {
    // Hold the actual lock so we update the canonical state, not a clone.
    // The webview's existence is the source of truth for `exists` — we
    // also listen for it on every other command via set_state(), but the
    // catch-up here handles cases where the webview was closed externally
    // (e.g. parent window closed).
    let mut s = lock_state();
    s.exists = _app.webviews().get(WEBVIEW_LABEL).is_some();
    Ok(s.clone())
}

// ── Navigation ───────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn embedded_browser_navigate<R: Runtime>(
    app: AppHandle<R>,
    url: String,
) -> Result<(), String> {
    let safe_url = sanitize_url(&url)?;
    let webview = app
        .webviews()
        .get(WEBVIEW_LABEL)
        .cloned()
        .ok_or_else(|| "Embedded browser not initialized".to_string())?;
    let parsed = safe_url
        .parse()
        .map_err(|e| format!("Invalid URL: {}", e))?;
    webview
        .navigate(parsed)
        .map_err(|e| format!("navigate failed: {}", e))?;
    set_state(true, Some(safe_url), None);
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_back<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    eval_simple(&app, "history.back()").await
}

#[tauri::command]
pub async fn embedded_browser_forward<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    eval_simple(&app, "history.forward()").await
}

#[tauri::command]
pub async fn embedded_browser_refresh<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    eval_simple(&app, "location.reload()").await
}

#[tauri::command]
pub async fn embedded_browser_get_url<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    let result = eval_with_result(&app, "window.location.href").await?;
    Ok(result.as_str().unwrap_or("").to_string())
}

// ── JS Eval (with result) ────────────────────────────────────────────────────

/// Fire-and-forget eval that surfaces JS exceptions. Previously this just
/// dispatched `webview.eval()` and returned `Ok(())` even on exceptions, which
/// silently swallowed every error. We now route through `eval_with_result` so
/// the caller can react to thrown exceptions and timeouts.
async fn eval_simple<R: Runtime>(app: &AppHandle<R>, js: &str) -> Result<(), String> {
    let _ = eval_with_result(app, js).await?;
    Ok(())
}

async fn eval_with_result<R: Runtime>(app: &AppHandle<R>, js: &str) -> Result<Value, String> {
    let webview = app
        .webviews()
        .get(WEBVIEW_LABEL)
        .cloned()
        .ok_or_else(|| "Embedded browser not initialized".to_string())?;

    // Wrap user JS in an IIFE that ALWAYS returns a structured
    // `{ok: bool, value?, error?}` object, even on exception. This way we
    // never silently swallow a JS error and we can always deserialize
    // the result on the Rust side.
    let wrapped = format!(
        r#"(() => {{
            try {{
                const __r = (function(){{ return ({js}); }})();
                return JSON.stringify({{ ok: true, value: __r }});
            }} catch (e) {{
                const __msg = (e && (e.stack || e.message)) ? (e.stack || e.message) : String(e);
                return JSON.stringify({{ ok: false, error: String(__msg) }});
            }}
        }})()"#,
        js = js
    );

    let (tx, rx) = oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    webview
        .eval_with_callback(wrapped, move |result| {
            if let Ok(mut guard) = tx.lock() {
                if let Some(sender) = guard.take() {
                    let _ = sender.send(result);
                }
            }
        })
        .map_err(|e| format!("eval_with_callback failed: {}", e))?;

    let raw = tokio::time::timeout(EVAL_TIMEOUT, rx)
        .await
        .map_err(|_| format!("JS eval timed out after {}s", EVAL_TIMEOUT.as_secs()))?
        .map_err(|_| "JS eval callback dropped".to_string())?;

    // Tauri 2.x's `eval_with_callback` may JSON-stringify the JS return value,
    // so the `raw` we receive is either a JSON string of our wrapper's
    // output, or our wrapper's output already parsed. We try once, and if
    // the result is a JSON string we parse it again. If both parses fail we
    // surface a clear error rather than silently returning `parse_failed`.
    let outer: Value = serde_json::from_str(&raw).unwrap_or(Value::String(raw.clone()));
    let inner_str = match &outer {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let parsed: Value = serde_json::from_str(&inner_str).map_err(|e| {
        format!(
            "eval_with_result: failed to parse wrapped JS result: {} (raw: {})",
            e, inner_str
        )
    })?;
    if parsed.get("ok") == Some(&Value::Bool(true)) {
        Ok(parsed.get("value").cloned().unwrap_or(Value::Null))
    } else {
        let err = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown error")
            .to_string();
        Err(format!("JS error: {}", err))
    }
}

#[tauri::command]
pub async fn embedded_browser_eval<R: Runtime>(
    app: AppHandle<R>,
    js: String,
) -> Result<String, String> {
    let val = eval_with_result(&app, &js).await?;
    Ok(serde_json::to_string(&val).unwrap_or_default())
}

// ── Coordinate-based input (synthetic events) ────────────────────────────────

#[tauri::command]
pub async fn embedded_browser_click<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    validate_coords(x, y)?;
    let js = format!(
        r#"(() => {{
            const el = document.elementFromPoint({x}, {y});
            if (!el) throw new Error('no element at ({x},{y})');
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const opts = {{ bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }};
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
            el.dispatchEvent(new MouseEvent('click', opts));
            if (typeof el.focus === 'function') el.focus();
            return 'ok';
        }})()"#,
        x = x,
        y = y
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_double_click<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    validate_coords(x, y)?;
    let js = format!(
        r#"(() => {{
            const el = document.elementFromPoint({x}, {y});
            if (!el) throw new Error('no element at ({x},{y})');
            const opts = {{ bubbles: true, cancelable: true, view: window, clientX: {x}, clientY: {y} }};
            el.dispatchEvent(new MouseEvent('click', opts));
            el.dispatchEvent(new MouseEvent('click', opts));
            el.dispatchEvent(new MouseEvent('dblclick', opts));
            return 'ok';
        }})()"#,
        x = x,
        y = y
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_right_click<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    validate_coords(x, y)?;
    let js = format!(
        r#"(() => {{
            const el = document.elementFromPoint({x}, {y});
            if (!el) throw new Error('no element at ({x},{y})');
            const opts = {{ bubbles: true, cancelable: true, view: window, clientX: {x}, clientY: {y}, button: 2 }};
            el.dispatchEvent(new MouseEvent('contextmenu', opts));
            return 'ok';
        }})()"#,
        x = x,
        y = y
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_mouse_move<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
) -> Result<(), String> {
    validate_coords(x, y)?;
    let js = format!(
        r#"(() => {{
            const el = document.elementFromPoint({x}, {y});
            if (el) el.dispatchEvent(new MouseEvent('mousemove', {{ bubbles: true, clientX: {x}, clientY: {y} }}));
            return 'ok';
        }})()"#,
        x = x,
        y = y
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_drag<R: Runtime>(
    app: AppHandle<R>,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
) -> Result<(), String> {
    validate_coords(x1, y1)?;
    validate_coords(x2, y2)?;
    // Use the real HTML5 drag events (dragstart → dragenter → dragover → drop
    // → dragend) with a shared DataTransfer, not just mouse events. Capture
    // el1 once and dispatch on it for dragstart/dragend so the same source
    // element owns the operation.
    let js = format!(
        r#"(() => {{
            const el1 = document.elementFromPoint({x1}, {y1});
            if (!el1) throw new Error('no element at start ({x1},{y1})');
            const el2 = document.elementFromPoint({x2}, {y2});
            if (!el2) throw new Error('no element at end ({x2},{y2})');
            const dt = new DataTransfer();
            const startOpts = {{ bubbles: true, cancelable: true, clientX: {x1}, clientY: {y1}, button: 0, dataTransfer: dt }};
            el1.dispatchEvent(new DragEvent('dragstart', startOpts));
            const moveOpts = {{ bubbles: true, cancelable: true, clientX: {x2}, clientY: {y2}, button: 0, dataTransfer: dt }};
            el2.dispatchEvent(new DragEvent('dragenter', moveOpts));
            el2.dispatchEvent(new DragEvent('dragover', moveOpts));
            const dropOpts = {{ bubbles: true, cancelable: true, clientX: {x2}, clientY: {y2}, button: 0, dataTransfer: dt }};
            el2.dispatchEvent(new DragEvent('drop', dropOpts));
            const endOpts = {{ bubbles: true, cancelable: true, clientX: {x2}, clientY: {y2}, button: 0, dataTransfer: dt }};
            el1.dispatchEvent(new DragEvent('dragend', endOpts));
            return 'ok';
        }})()"#,
        x1 = x1,
        y1 = y1,
        x2 = x2,
        y2 = y2
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_scroll<R: Runtime>(
    app: AppHandle<R>,
    x: f64,
    y: f64,
    direction: String,
) -> Result<(), String> {
    validate_coords(x, y)?;
    let (dx, dy) = match direction.as_str() {
        "up" => (0, -500),
        "down" => (0, 500),
        "left" => (-500, 0),
        "right" => (500, 0),
        _ => return Err(format!("Invalid direction: {}", direction)),
    };
    let js = format!(
        r#"(() => {{
            const el = document.elementFromPoint({x}, {y});
            if (el) el.dispatchEvent(new WheelEvent('wheel', {{ bubbles: true, deltaX: {dx}, deltaY: {dy} }}));
            window.scrollBy({dx}, {dy});
            return 'ok';
        }})()"#,
        x = x,
        y = y,
        dx = dx,
        dy = dy
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

// ── Keyboard ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn embedded_browser_type<R: Runtime>(
    app: AppHandle<R>,
    text: String,
) -> Result<(), String> {
    let text_json = js_string(&text);
    let js = format!(
        r#"(() => {{
            const text = {text};
            const el = document.activeElement || document.body;
            const tag = (el.tagName || '').toLowerCase();
            const isInput = tag === 'input' || tag === 'textarea';
            if (isInput) {{
                const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
                const setter = descriptor && descriptor.set;
                const newVal = (el.value || '') + text;
                if (setter) setter.call(el, newVal); else el.value = newVal;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return 'typed:input';
            }}
            if (el.isContentEditable) {{
                document.execCommand && document.execCommand('insertText', false, text);
                el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: text }}));
                return 'typed:contenteditable';
            }}
            for (const ch of text) {{
                const opts = {{ key: ch, bubbles: true }};
                el.dispatchEvent(new KeyboardEvent('keydown', opts));
                el.dispatchEvent(new KeyboardEvent('keypress', opts));
                el.dispatchEvent(new KeyboardEvent('keyup', opts));
            }}
            return 'typed:keys';
        }})()"#,
        text = text_json
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_hotkey<R: Runtime>(
    app: AppHandle<R>,
    keys: String,
) -> Result<(), String> {
    let parts: Vec<&str> = keys.split('+').collect();
    let ctrl = parts.iter().any(|k| k.trim().eq_ignore_ascii_case("ctrl"));
    let shift = parts.iter().any(|k| k.trim().eq_ignore_ascii_case("shift"));
    let alt = parts.iter().any(|k| k.trim().eq_ignore_ascii_case("alt"));
    let meta = parts
        .iter()
        .any(|k| k.trim().eq_ignore_ascii_case("meta") || k.trim().eq_ignore_ascii_case("cmd"));
    let main_key = parts.last().map(|s| s.trim()).unwrap_or("");
    let main_json = js_string(main_key);

    let js = format!(
        r#"(() => {{
            const el = document.activeElement || document.body;
            const opts = {{ key: {key}, ctrlKey: {ctrl}, shiftKey: {shift}, altKey: {alt}, metaKey: {meta}, bubbles: true }};
            el.dispatchEvent(new KeyboardEvent('keydown', opts));
            el.dispatchEvent(new KeyboardEvent('keyup', opts));
            return 'ok';
        }})()"#,
        key = main_json,
        ctrl = ctrl,
        shift = shift,
        alt = alt,
        meta = meta
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

// ── DOM-aware control ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn embedded_browser_click_selector<R: Runtime>(
    app: AppHandle<R>,
    selector: String,
) -> Result<(), String> {
    let sel = js_string(&selector);
    let js = format!(
        r#"(() => {{
            const el = document.querySelector({sel});
            if (!el) throw new Error('Selector not found: ' + {sel});
            el.scrollIntoView({{ block: 'center', behavior: 'instant' }});
            if (typeof el.focus === 'function') el.focus();
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const opts = {{ bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }};
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
            el.dispatchEvent(new MouseEvent('click', opts));
            return 'ok';
        }})()"#,
        sel = sel
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_click_text<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    role: Option<String>,
) -> Result<(), String> {
    let text_json = js_string(&text);
    let role_json = js_string(role.as_deref().unwrap_or(""));
    let js = format!(
        r#"(() => {{
            const text = {text}.toLowerCase().trim();
            const role = {role};
            const candidates = Array.from(document.querySelectorAll('a, button, [role="button"], [role="link"], input[type="button"], input[type="submit"], [onclick]'));
            const filtered = role
                ? candidates.filter(el => (el.getAttribute('role') || el.tagName.toLowerCase()) === role)
                : candidates;
            let best = null, bestScore = -1;
            for (const el of filtered) {{
                const t = ((el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '') + '').toLowerCase().trim();
                if (!t) continue;
                let score = -1;
                if (t === text) score = 100;
                else if (t.includes(text)) score = 50 - Math.abs(t.length - text.length);
                else if (text.includes(t)) score = 30;
                if (score > bestScore) {{ bestScore = score; best = el; }}
            }}
            if (!best) throw new Error('No clickable element matched: ' + text);
            best.scrollIntoView({{ block: 'center', behavior: 'instant' }});
            if (typeof best.focus === 'function') best.focus();
            const r = best.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            const opts = {{ bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }};
            best.dispatchEvent(new MouseEvent('mousedown', opts));
            best.dispatchEvent(new MouseEvent('mouseup', opts));
            best.dispatchEvent(new MouseEvent('click', opts));
            return 'ok:' + (best.innerText || best.value || '').slice(0, 80);
        }})()"#,
        text = text_json,
        role = role_json
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_type_in_selector<R: Runtime>(
    app: AppHandle<R>,
    selector: String,
    text: String,
    clear: Option<bool>,
) -> Result<(), String> {
    let sel = js_string(&selector);
    let text_json = js_string(&text);
    let clear_v = clear.unwrap_or(false);
    let js = format!(
        r#"(() => {{
            const el = document.querySelector({sel});
            if (!el) throw new Error('Selector not found: ' + {sel});
            el.scrollIntoView({{ block: 'center', behavior: 'instant' }});
            if (typeof el.focus === 'function') el.focus();
            const tag = (el.tagName || '').toLowerCase();
            const isInput = tag === 'input' || tag === 'textarea';
            if (isInput) {{
                const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
                const setter = descriptor && descriptor.set;
                const newVal = ({clear} ? '' : (el.value || '')) + {text};
                if (setter) setter.call(el, newVal); else el.value = newVal;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return 'typed:input';
            }}
            if (el.isContentEditable) {{
                if ({clear}) el.innerText = '';
                document.execCommand && document.execCommand('insertText', false, {text});
                el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: {text} }}));
                return 'typed:contenteditable';
            }}
            throw new Error('Element is not input/textarea/contenteditable');
        }})()"#,
        sel = sel,
        text = text_json,
        clear = clear_v
    );
    eval_with_result(&app, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn embedded_browser_dom_summary<R: Runtime>(
    app: AppHandle<R>,
    max_items: Option<usize>,
) -> Result<String, String> {
    let cap = max_items.unwrap_or(80).max(10).min(300);
    let js = format!(
        r#"(() => {{
            const cap = {cap};
            const out = [];
            const seen = new Set();
            function describe(el, kind) {{
                if (seen.has(el)) return;
                seen.add(el);
                const r = el.getBoundingClientRect();
                if (r.width < 1 || r.height < 1) return;
                if (r.bottom < 0 || r.top > (window.innerHeight + 200)) return;
                let label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('alt') || el.name || '').trim();
                if (label.length > 120) label = label.slice(0, 120) + '...';
                const id = el.id ? '#' + el.id : '';
                const cls = (typeof el.className === 'string' && el.className) ? '.' + el.className.split(/\s+/).slice(0, 2).join('.') : '';
                const sel = el.tagName.toLowerCase() + id + cls;
                out.push({{ kind, label, selector: sel, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) }});
            }}
            document.querySelectorAll('a, button, [role="button"], [role="link"], [onclick]').forEach(el => describe(el, 'button'));
            document.querySelectorAll('input, textarea, select, [contenteditable="true"]').forEach(el => describe(el, 'input'));
            document.querySelectorAll('h1, h2, h3').forEach(el => describe(el, 'heading'));
            const result = {{
                title: document.title,
                url: location.href,
                items: out.slice(0, cap)
            }};
            return JSON.stringify(result);
        }})()"#,
        cap = cap
    );
    let val = eval_with_result(&app, &js).await?;
    Ok(val.as_str().unwrap_or("{}").to_string())
}

#[tauri::command]
pub async fn embedded_browser_read_text<R: Runtime>(
    app: AppHandle<R>,
) -> Result<String, String> {
    let js = r#"(() => {
        const title = document.title || '';
        const url = window.location.href || '';
        const text = (document.body && document.body.innerText) ? document.body.innerText : '';
        return JSON.stringify({ title, url, text: text.slice(0, 8000) });
    })()"#;
    let val = eval_with_result(&app, js).await?;
    let raw = val.as_str().unwrap_or("{}");
    let parsed: Value = serde_json::from_str(raw).unwrap_or(json!({}));
    let title = parsed["title"].as_str().unwrap_or("");
    let url = parsed["url"].as_str().unwrap_or("");
    let text = parsed["text"].as_str().unwrap_or("");
    Ok(format!("[Page: {} — {}]\n{}", title, url, text))
}
