use chromiumoxide::browser::{Browser, BrowserConfig, HeadlessMode};
use chromiumoxide::page::ScreenshotParams;
use chromiumoxide::handler::viewport::Viewport;
use chromiumoxide::layout::Point;
use futures::StreamExt;
use lazy_static::lazy_static;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use base64::Engine;
use serde::{Deserialize, Serialize};

const CDP_TIMEOUT: Duration = Duration::from_secs(30);
const NAV_TIMEOUT: Duration = Duration::from_secs(30);
const POST_NAV_FALLBACK_SLEEP: Duration = Duration::from_millis(500);
const MAX_HTML_BYTES: usize = 2_000_000;
const MAX_PNG_BYTES: usize = 5 * 1024 * 1024;

// Lock acquisition order: always BROWSER first, then PAGE. Never the reverse.
// This is required to prevent deadlocks between clear_browser_state and
// get_or_launch_page.
lazy_static! {
    static ref BROWSER: Arc<Mutex<Option<Browser>>> = Arc::new(Mutex::new(None));
    static ref PAGE: Arc<Mutex<Option<chromiumoxide::Page>>> = Arc::new(Mutex::new(None));
    static ref BROWSER_STATUS: Arc<Mutex<BrowserStatus>> = Arc::new(Mutex::new(BrowserStatus::default()));
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BrowserStatus {
    pub status: String,
    pub has_browser: bool,
    pub has_page: bool,
    pub url: Option<String>,
    pub last_error: Option<String>,
}

/// Check if a Chromium/Chrome binary is available WITHOUT launching anything.
/// Returns the path and a list of candidates checked.
pub fn check_browser_setup() -> Result<(bool, String, Vec<String>), String> {
    let candidates = if cfg!(target_os = "linux") {
        vec![
            "chromium-browser",
            "chromium",
            "google-chrome",
            "google-chrome-stable",
            "/usr/bin/chromium-browser",
            "/usr/bin/chromium",
            "/usr/bin/google-chrome",
            "/snap/bin/chromium",
            "/usr/lib/chromium/chromium",
            "/usr/lib/chromium-browser/chromium-browser",
        ]
    } else if cfg!(target_os = "macos") {
        vec![
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "google-chrome",
            "chromium",
        ]
    } else {
        vec![
            "chrome.exe",
            "chromium.exe",
            "google-chrome",
            "chromium",
        ]
    };

    let mut checked: Vec<String> = Vec::new();
    let mut found: Option<String> = None;

    for candidate in &candidates {
        if candidate.starts_with('/') {
            if std::path::Path::new(candidate).exists() {
                found = Some(candidate.to_string());
                checked.push(format!("{} [FOUND]", candidate));
                break;
            } else {
                checked.push(format!("{} [not found]", candidate));
            }
        } else {
            // Check if binary is in PATH
            if let Ok(output) = std::process::Command::new("which").arg(candidate).output() {
                if output.status.success() {
                    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !path.is_empty() {
                        found = Some(path.clone());
                        checked.push(format!("{} -> {} [FOUND]", candidate, path));
                        break;
                    } else {
                        checked.push(format!("{} [not in PATH]", candidate));
                    }
                } else {
                    checked.push(format!("{} [not in PATH]", candidate));
                }
            } else {
                checked.push(format!("{} [which command failed]", candidate));
            }
        }
    }

    if let Some(path) = found {
        Ok((true, path, checked))
    } else {
        Ok((false, "".into(), checked))
    }
}

#[tauri::command]
pub async fn browser_check_setup() -> Result<String, String> {
    let (available, path, checked) = check_browser_setup()?;
    let message = if available {
        format!("Browser ready: {}", &path)
    } else {
        "Chrome/Chromium not found. Install with: sudo apt install chromium-browser".to_string()
    };
    let status = crate::agent::BrowserSetupStatus {
        available,
        path,
        checked,
        message,
    };
    Ok(serde_json::to_string(&status).unwrap_or_default())
}

fn find_chromium_binary() -> Option<String> {
    let candidates = if cfg!(target_os = "linux") {
        vec![
            "chromium-browser",
            "chromium",
            "google-chrome",
            "google-chrome-stable",
            "/usr/bin/chromium-browser",
            "/usr/bin/chromium",
            "/usr/bin/google-chrome",
            "/snap/bin/chromium",
            "/usr/lib/chromium/chromium",
            "/usr/lib/chromium-browser/chromium-browser",
        ]
    } else if cfg!(target_os = "macos") {
        vec![
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
            "google-chrome",
            "chromium",
        ]
    } else {
        vec![
            "chrome.exe",
            "chromium.exe",
            "google-chrome",
            "chromium",
        ]
    };

    for candidate in candidates {
        if candidate.starts_with('/') {
            if std::path::Path::new(candidate).exists() {
                return Some(candidate.to_string());
            }
        } else {
            // Check if binary is in PATH
            if let Ok(output) = std::process::Command::new("which").arg(candidate).output() {
                if output.status.success() {
                    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
            // On Windows, try where
            #[cfg(target_os = "windows")]
            if let Ok(output) = std::process::Command::new("where").arg(candidate).output() {
                if output.status.success() {
                    let path = String::from_utf8_lossy(&output.stdout).lines().next().unwrap_or("").trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
        }
    }
    None
}

async fn set_status(status: &str, has_browser: bool, has_page: bool, url: Option<String>, last_error: Option<String>) {
    let mut s = BROWSER_STATUS.lock().await;
    s.status = status.to_string();
    s.has_browser = has_browser;
    s.has_page = has_page;
    s.url = url;
    s.last_error = last_error;
}

async fn get_page_url(page: &chromiumoxide::Page) -> Option<String> {
    match eval_js(page, "window.location.href").await {
        Ok(Value::String(url)) => Some(url),
        _ => None,
    }
}

async fn clear_browser_state() {
    // Lock order: BROWSER first, then PAGE. Must match get_or_launch_page.
    let mut browser_lock = BROWSER.lock().await;
    let mut page_lock = PAGE.lock().await;
    *page_lock = None;
    *browser_lock = None;
    drop(page_lock);
    drop(browser_lock);
    set_status("not_initialized", false, false, None, None).await;
}

async fn get_or_launch_page() -> Result<chromiumoxide::Page, String> {
    // Lock order: acquire BROWSER first, then PAGE. This matches clear_browser_state
    // and prevents lock-order inversion deadlocks.
    let mut browser_lock = BROWSER.lock().await;

    // First check if we already have a page; if so, verify it's alive
    {
        let mut page_lock = PAGE.lock().await;
        if let Some(page) = page_lock.as_ref() {
            // Verify the page is still alive by evaluating a simple JS expression
            match eval_js(page, "1+1").await {
                Ok(val) if val == json!(2) => {
                    // Page is alive
                    return Ok(page.clone());
                }
                _ => {
                    // Page is dead, clear it
                    *page_lock = None;
                }
            }
        }
    } // page_lock dropped here via block scope

    // Check if existing browser is still alive
    if let Some(browser) = browser_lock.as_ref() {
        // Try to create a new page to verify browser health
        match tokio::time::timeout(CDP_TIMEOUT, browser.new_page("about:blank")).await {
            Ok(Ok(new_page)) => {
                let mut page_lock = PAGE.lock().await;
                *page_lock = Some(new_page.clone());
                drop(page_lock);
                let url = get_page_url(&new_page).await;
                set_status("ok:active", true, true, url, None).await;
                return Ok(new_page);
            }
            Ok(Err(_)) | Err(_) => {
                // Browser is dead or hung — clear it
                *browser_lock = None;
            }
        }
    }

    if browser_lock.is_none() {
        // Find a Chromium binary
        let binary = find_chromium_binary()
            .ok_or_else(|| {
                let err_msg = "Chrome/Chromium not found. Install with: sudo apt install chromium-browser OR download from https://www.google.com/chrome/".to_string();
                tokio::spawn(set_status("no_binary", false, false, None, Some(err_msg.clone())));
                err_msg
            })?;

        set_status("launching", false, false, None, None).await;

        // Try launching with multiple configurations (headful mode — visible browser window)
        let configs: Vec<(&str, BrowserConfig)> = vec![
            // Config 1: No sandbox + headful + stability flags
            ("no_sandbox_headful", BrowserConfig::builder()
                .chrome_executable(&binary)
                .no_sandbox()
                .viewport(Viewport { width: 1280, height: 720, ..Default::default() })
                .arg("--disable-gpu")
                .arg("--disable-dev-shm-usage")
                .arg("--disable-software-rasterizer")
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .arg("--disable-background-networking")
                .arg("--disable-extensions")
                .build()
                .map_err(|e| format!("Failed to build browser config: {}", e))?),
            // Config 2: Headful with new headless as fallback
            ("headful_fallback", BrowserConfig::builder()
                .chrome_executable(&binary)
                .no_sandbox()
                .headless_mode(HeadlessMode::New)
                .viewport(Viewport { width: 1280, height: 720, ..Default::default() })
                .arg("--disable-gpu")
                .arg("--disable-dev-shm-usage")
                .arg("--disable-software-rasterizer")
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .arg("--disable-background-networking")
                .arg("--disable-extensions")
                .build()
                .map_err(|e| format!("Failed to build browser config: {}", e))?),
        ];

        let mut last_error = String::new();
        for (config_name, config) in configs {
            log::info!("Trying browser config: {}", config_name);
            match Browser::launch(config).await {
                Ok((browser, mut handler)) => {
                    // Spawn handler task with crash detection
                    tokio::spawn(async move {
                        let mut crashed_reason: Option<String> = None;
                        while let Some(event) = handler.next().await {
                            if let Err(e) = event {
                                log::warn!("Browser handler event error: {:?}", e);
                                crashed_reason = Some(format!("Browser handler error: {}", e));
                                break;
                            }
                        }
                        // handler.next() returned None (clean disconnect) or Err.
                        // In both cases the browser process is gone — always run cleanup.
                        log::warn!(
                            "Browser process ended: {}",
                            crashed_reason.as_deref().unwrap_or("clean disconnect")
                        );
                        // Lock order: BROWSER first, then PAGE.
                        let mut browser_lock = BROWSER.lock().await;
                        let mut page_lock = PAGE.lock().await;
                        *page_lock = None;
                        *browser_lock = None;
                        drop(page_lock);
                        drop(browser_lock);
                        set_status(
                            "crashed",
                            false,
                            false,
                            None,
                            Some(crashed_reason.unwrap_or_else(|| "Browser process disconnected".to_string())),
                        )
                        .await;
                    });
                    
                    *browser_lock = Some(browser);
                    set_status(&format!("ok:{}", config_name), true, false, None, None).await;
                    log::info!("Browser launched successfully with config: {}", config_name);
                    // Let Chrome stabilize before creating pages
                    tokio::time::sleep(tokio::time::Duration::from_millis(1000)).await;
                    break;
                }
                Err(e) => {
                    last_error = format!("Config '{}': {}", config_name, e);
                    log::warn!("Browser launch failed with config {}: {}", config_name, e);
                    continue;
                }
            }
        }

        if browser_lock.is_none() {
            let err_msg = format!(
                "Failed to launch Chromium with all configurations. Last error: {}\n\n\
                 Troubleshooting:\n\
                 1. Install Chromium: sudo apt install chromium-browser\n\
                 2. On Ubuntu 23+, run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\n\
                 3. Or run with: --no-sandbox flag",
                last_error
            );
            set_status("launch_failed", false, false, None, Some(err_msg.clone())).await;
            return Err(err_msg);
        }
    }

    // Create page from the browser
    let page = {
        let browser = browser_lock.as_ref().unwrap();
        match tokio::time::timeout(CDP_TIMEOUT, browser.new_page("about:blank")).await {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => {
                return Err(format!("Failed to create page: {}", e));
            }
            Err(_) => {
                return Err(format!("new_page timed out after {:?}", CDP_TIMEOUT));
            }
        }
    }; // browser lock can now be dropped

    // Wait for page to fully initialize before using it
    bounded_wait_for_navigation(&page).await;

    // Verify page is alive
    match eval_js(&page, "1+1").await {
        Ok(val) if val == json!(2) => {
            // Page is alive and responding
        }
        _ => {
            // Page died immediately — browser may have crashed
            clear_browser_state().await;
            return Err("Browser page failed to initialize. Chrome may have crashed. Try again.".to_string());
        }
    }

    // Store the page
    drop(browser_lock);
    let mut page_lock = PAGE.lock().await;
    *page_lock = Some(page.clone());
    let url = get_page_url(&page).await;
    set_status("ok:active", true, true, url, None).await;
    
    Ok(page)
}

async fn eval_js(page: &chromiumoxide::Page, js: &str) -> Result<Value, String> {
    let fut = page.evaluate(js);
    let result = match tokio::time::timeout(CDP_TIMEOUT, fut).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => {
            return Err(format!("JS eval failed: {}", e));
        }
        Err(_) => {
            return Err(format!("JS eval timed out after {:?}", CDP_TIMEOUT));
        }
    };
    let val = result.into_value::<Value>().unwrap_or(json!(null));
    Ok(val)
}

/// Best-effort wait for the page's load event after a navigation trigger.
/// Falls back to a short sleep if `wait_for_navigation` errors or the timeout
/// elapses. This avoids the previous 500/800ms hardcoded sleeps that fired
/// regardless of how long the navigation actually took.
async fn bounded_wait_for_navigation(page: &chromiumoxide::Page) {
    let _ = tokio::time::timeout(NAV_TIMEOUT, page.wait_for_navigation()).await;
    tokio::time::sleep(POST_NAV_FALLBACK_SLEEP).await;
}

/// Reset the browser context for the active page: clear all cookies and
/// local/session storage. Should be called by the UI when the user opens a
/// new project to avoid leaking state across projects.
///
/// Best-effort: any error is logged but does not propagate.
pub async fn clear_browser_context() {
    // Lock order: BROWSER first, then PAGE.
    let browser_lock = BROWSER.lock().await;
    let page_lock = PAGE.lock().await;
    if browser_lock.is_none() || page_lock.is_none() {
        return;
    }
    let page = match page_lock.as_ref() {
        Some(p) => p.clone(),
        None => return,
    };
    drop(page_lock);
    drop(browser_lock);

    if let Err(e) = page.delete_cookies(Vec::new()).await {
        log::warn!("Failed to delete cookies: {:?}", e);
    }
    let js = r#"
        (() => {
            try { localStorage.clear(); } catch (e) {}
            try { sessionStorage.clear(); } catch (e) {}
            try {
                document.cookie.split(';').forEach(c => {
                    const eq = c.indexOf('=');
                    const name = (eq > -1 ? c.slice(0, eq) : c).trim();
                    if (name) {
                        document.cookie = name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
                    }
                });
            } catch (e) {}
            return 'cleared';
        })()
    "#;
    if let Err(e) = eval_js(&page, js).await {
        log::warn!("Failed to clear storage: {}", e);
    }
}

// ── Navigation ──

/// SSRF guard: returns Err if the URL host is private/internal/loopback/etc.
/// Uses `url::Url` for scheme/host parsing and rejects anything that is not
/// exactly `http` or `https`. Hostnames must not be empty.
fn validate_navigation_url(url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;

    // Only allow http(s). url::Url already lowercases the scheme.
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "Blocked navigation to URL with scheme '{}' (only http/https allowed): {}",
            scheme, url
        ));
    }

    // Reject empty hosts — these can be parsed but resolve to localhost-ish
    // or attacker-controlled targets depending on the platform resolver.
    let host = parsed.host_str().map(|h| h.to_ascii_lowercase());
    let host = match host {
        Some(h) if !h.is_empty() => h,
        _ => return Err(format!("Blocked navigation: URL has no host: {}", url)),
    };

    // Block obvious host aliases for loopback / private addresses.
    let blocked_hosts = [
        "localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback",
        "127.0.0.1", "0.0.0.0", "::1", "::", "0",
        "0x7f000001", "0177.0.0.1", "127.1", "2130706433",
    ];
    if blocked_hosts.iter().any(|h| host == *h) {
        return Err(format!("Navigation blocked: {} is a private/internal address", host));
    }

    // If the host is a literal IP, check it against the full blocklist.
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if let Some(why) = blocked_ip_reason(&ip) {
            return Err(format!("Navigation blocked: {} ({})", ip, why));
        }
    }

    Ok(parsed)
}

/// Returns Some(reason) if the given IP address is in a private/internal/
/// unsafe range that should never be reachable from a navigation. Covers:
/// loopback, link-local, RFC1918, CGNAT (100.64/10), ULA (fc00::/7),
/// IPv6 multicast (ff00::/8), 6to4 (2002::/16), IPv4-mapped IPv6, broadcast,
/// unspecified, and documentation ranges.
fn blocked_ip_reason(ip: &std::net::IpAddr) -> Option<&'static str> {
    match ip {
        std::net::IpAddr::V4(v4) => {
            if v4.is_loopback() {
                return Some("loopback");
            }
            if v4.is_private() {
                return Some("RFC1918 private");
            }
            if v4.is_link_local() {
                return Some("link-local 169.254/16");
            }
            if v4.is_unspecified() || v4.is_broadcast() {
                return Some("unspecified/broadcast");
            }
            if v4.is_documentation() {
                return Some("documentation range");
            }
            // CGNAT 100.64.0.0/10
            let o = v4.octets();
            if o[0] == 100 && (o[1] >= 64 && o[1] <= 127) {
                return Some("CGNAT 100.64/10");
            }
            // 0.0.0.0/8 is already covered by is_unspecified/broadcast checks above,
            // but be defensive in case a future standard lib changes the helpers.
            if o[0] == 0 {
                return Some("0.0.0.0/8");
            }
            // 127.0.0.0/8 already covered by is_loopback; 10/8, 172.16/12, 192.168/16
            // already covered by is_private. 169.254/16 already covered by is_link_local.
            None
        }
        std::net::IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() {
                return Some("loopback/unspecified");
            }
            // Multicast ff00::/8 — first octet 0xff
            if v6.segments()[0] == 0xff {
                return Some("IPv6 multicast ff00::/8");
            }
            // Link-local fe80::/10
            if (v6.segments()[0] & 0xffc0) == 0xfe80 {
                return Some("IPv6 link-local fe80::/10");
            }
            // Unique local addresses fc00::/7
            if (v6.segments()[0] & 0xfe00) == 0xfc00 {
                return Some("IPv6 ULA fc00::/7");
            }
            // 6to4 2002::/16
            if v6.segments()[0] == 0x2002 {
                return Some("IPv6 6to4 2002::/16");
            }
            // IPv4-mapped IPv6 — first 80 bits zero, next 16 either 0 or 0xffff
            let s = v6.segments();
            if s[0] == 0 && s[1] == 0 && s[2] == 0 && s[3] == 0 && s[4] == 0
                && (s[5] == 0 || s[5] == 0xffff)
            {
                return Some("IPv4-mapped IPv6");
            }
            // ::ffff:0:0/96 IPv4-translated — covered by the check above when s[5]==0xffff.
            None
        }
    }
}

#[tauri::command]
pub async fn browser_navigate(url: String) -> Result<String, String> {
    // Pre-flight SSRF / scheme / host validation.
    let initial = validate_navigation_url(&url)?;

    // Retry navigation up to 3 times — the browser may crash on first launch
    let mut last_err = String::new();
    for attempt in 0..3 {
        let page = match get_or_launch_page().await {
            Ok(p) => p,
            Err(e) => {
                last_err = e;
                // Clear state so next attempt relaunches
                clear_browser_state().await;
                tokio::time::sleep(POST_NAV_FALLBACK_SLEEP).await;
                continue;
            }
        };

        // Set navigating status
        set_status("navigating", true, true, Some(url.clone()), None).await;

        // Wrap goto in a timeout so a hung CDP call can't wedge us forever.
        let nav_target = url.clone();
        let goto_result = tokio::time::timeout(NAV_TIMEOUT, page.goto(nav_target.as_str())).await;
        match goto_result {
            Ok(Ok(_)) => {
                bounded_wait_for_navigation(&page).await;

                // DNS-rebinding / redirect SSRF guard: the page may have followed
                // a redirect to a private host that we never validated up front.
                let current_url = get_page_url(&page).await;
                if let Some(ref cur) = current_url {
                    if let Err(e) = validate_navigation_url(cur) {
                        log::warn!("Post-navigation URL rejected: {}", e);
                        clear_browser_state().await;
                        return Err(format!(
                            "Navigation blocked after redirect: {}",
                            e
                        ));
                    }
                }
                set_status("ok:active", true, true, current_url.clone(), None).await;
                return Ok(format!(
                    "Navigated to {}",
                    current_url.unwrap_or_else(|| initial.to_string())
                ));
            }
            Ok(Err(e)) => {
                last_err = format!("Navigation failed: {}", e);
                log::warn!("Navigation attempt {} failed: {}", attempt + 1, last_err);
                clear_browser_state().await;
                tokio::time::sleep(POST_NAV_FALLBACK_SLEEP).await;
            }
            Err(_) => {
                last_err = format!("Navigation timed out after {:?}", NAV_TIMEOUT);
                log::warn!("Navigation attempt {} timed out", attempt + 1);
                clear_browser_state().await;
                tokio::time::sleep(POST_NAV_FALLBACK_SLEEP).await;
            }
        }
    }

    set_status("navigation_failed", false, false, None, Some(last_err.clone())).await;
    Err(last_err)
}

#[tauri::command]
pub async fn browser_back() -> Result<(), String> {
    let page = get_or_launch_page().await?;
    eval_js(&page, "window.history.back()").await?;
    bounded_wait_for_navigation(&page).await;
    let url = get_page_url(&page).await;
    set_status("ok:active", true, true, url, None).await;
    Ok(())
}

#[tauri::command]
pub async fn browser_forward() -> Result<(), String> {
    let page = get_or_launch_page().await?;
    eval_js(&page, "window.history.forward()").await?;
    bounded_wait_for_navigation(&page).await;
    let url = get_page_url(&page).await;
    set_status("ok:active", true, true, url, None).await;
    Ok(())
}

#[tauri::command]
pub async fn browser_refresh() -> Result<(), String> {
    let page = get_or_launch_page().await?;
    let reload = page.reload();
    match tokio::time::timeout(CDP_TIMEOUT, reload).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => return Err(format!("Refresh failed: {}", e)),
        Err(_) => {
            clear_browser_state().await;
            return Err(format!("Refresh timed out after {:?}", CDP_TIMEOUT));
        }
    }
    bounded_wait_for_navigation(&page).await;
    let url = get_page_url(&page).await;
    set_status("ok:active", true, true, url, None).await;
    Ok(())
}

// ── Screenshot ──

/// Take a screenshot of the active page, capped at MAX_PNG_BYTES.
/// On the first attempt we clip to the viewport; if the resulting PNG is
/// larger than the cap we retry once with a half-size clip. If it is still
/// too large, we return an error rather than an unbounded base64 blob.
#[tauri::command]
pub async fn browser_screenshot() -> Result<String, String> {
    let page = get_or_launch_page().await?;

    // Discover the viewport size in the page so we can set explicit clip bounds
    // and avoid capturing unbounded geometry.
    let (w, h) = match tokio::time::timeout(CDP_TIMEOUT, page.evaluate("[window.innerWidth, window.innerHeight]")).await {
        Ok(Ok(v)) => {
            let arr = v.into_value::<Value>().unwrap_or(json!([1280, 720]));
            (
                arr.get(0).and_then(|x| x.as_u64()).unwrap_or(1280).min(8192) as u32,
                arr.get(1).and_then(|x| x.as_u64()).unwrap_or(720).min(8192) as u32,
            )
        }
        _ => (1280u32, 720u32),
    };

    let mut clip = chromiumoxide::cdp::browser_protocol::page::Viewport {
        x: 0.0,
        y: 0.0,
        width: w as f64,
        height: h as f64,
        scale: 1.0,
    };

    let mut last_err: Option<String> = None;
    for attempt in 0..2 {
        let params = ScreenshotParams::builder()
            .from_surface(true)
            .clip(chromiumoxide::cdp::browser_protocol::page::Viewport {
                x: 0.0,
                y: 0.0,
                width: clip.width.max(1.0),
                height: clip.height.max(1.0),
                scale: 1.0,
            })
            .build();
        let bytes = match tokio::time::timeout(CDP_TIMEOUT, page.screenshot(params)).await {
            Ok(Ok(b)) => b,
            Ok(Err(e)) => {
                return Err(format!("Screenshot failed: {}", e));
            }
            Err(_) => {
                last_err = Some(format!("Screenshot timed out after {:?}", CDP_TIMEOUT));
                break;
            }
        };
        if bytes.len() <= MAX_PNG_BYTES {
            return Ok(base64::engine::general_purpose::STANDARD.encode(&bytes));
        }
        // First attempt too big: halve the clip and retry once.
        if attempt == 0 {
            log::warn!(
                "Screenshot {} bytes > cap {}; retrying at half size",
                bytes.len(),
                MAX_PNG_BYTES
            );
            clip.width = (clip.width / 2.0).max(1.0);
            clip.height = (clip.height / 2.0).max(1.0);
        } else {
            last_err = Some(format!(
                "Screenshot still {} bytes after downscale (cap {})",
                bytes.len(),
                MAX_PNG_BYTES
            ));
        }
    }

    Err(last_err.unwrap_or_else(|| "Screenshot failed: unknown error".to_string()))
}

// ── Coordinate-based mouse actions ──

/// Reject NaN / +inf / -inf coordinates before they reach the browser.
/// CDP would otherwise pass them through and produce undefined behaviour
/// in the renderer.
fn validate_coords(coords: &[(&str, f64)]) -> Result<(), String> {
    for (name, v) in coords {
        if !v.is_finite() {
            return Err(format!(
                "Invalid mouse coordinate {} = {} (must be finite)",
                name, v
            ));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_click(x: f64, y: f64) -> Result<(), String> {
    validate_coords(&[("x", x), ("y", y)])?;
    let page = get_or_launch_page().await?;
    let click = page.click(Point::new(x, y));
    match tokio::time::timeout(CDP_TIMEOUT, click).await {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(e)) => Err(format!("Click failed: {}", e)),
        Err(_) => Err(format!("Click timed out after {:?}", CDP_TIMEOUT)),
    }
}

#[tauri::command]
pub async fn browser_double_click(x: f64, y: f64) -> Result<(), String> {
    validate_coords(&[("x", x), ("y", y)])?;
    let page = get_or_launch_page().await?;
    let js = format!(
        r#"
        (() => {{
            const el = document.elementFromPoint({}, {});
            if (!el) return 'no element';
            el.dispatchEvent(new MouseEvent('dblclick', {{bubbles: true, clientX: {}, clientY: {}}}));
            return 'ok';
        }})()
        "#,
        x, y, x, y
    );
    eval_js(&page, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn browser_right_click(x: f64, y: f64) -> Result<(), String> {
    validate_coords(&[("x", x), ("y", y)])?;
    let page = get_or_launch_page().await?;
    let js = format!(
        r#"
        (() => {{
            const el = document.elementFromPoint({}, {});
            if (!el) return 'no element';
            el.dispatchEvent(new MouseEvent('contextmenu', {{bubbles: true, clientX: {}, clientY: {}, button: 2}}));
            return 'ok';
        }})()
        "#,
        x, y, x, y
    );
    eval_js(&page, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn browser_mouse_move(x: f64, y: f64) -> Result<(), String> {
    validate_coords(&[("x", x), ("y", y)])?;
    let page = get_or_launch_page().await?;
    let js = format!(
        r#"
        (() => {{
            const el = document.elementFromPoint({}, {});
            if (el) {{
                el.dispatchEvent(new MouseEvent('mousemove', {{bubbles: true, clientX: {}, clientY: {}}}));
            }}
            return 'ok';
        }})()
        "#,
        x, y, x, y
    );
    eval_js(&page, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn browser_drag(x1: f64, y1: f64, x2: f64, y2: f64) -> Result<(), String> {
    validate_coords(&[("x1", x1), ("y1", y1), ("x2", x2), ("y2", y2)])?;
    let page = get_or_launch_page().await?;
    let js = format!(
        r#"
        (() => {{
            const el1 = document.elementFromPoint({}, {});
            if (el1) {{
                el1.dispatchEvent(new MouseEvent('mousedown', {{bubbles: true, clientX: {}, clientY: {}, button: 0}}));
            }}
            const el2 = document.elementFromPoint({}, {});
            if (el2) {{
                el2.dispatchEvent(new MouseEvent('mousemove', {{bubbles: true, clientX: {}, clientY: {}, button: 0}}));
                el2.dispatchEvent(new MouseEvent('mouseup', {{bubbles: true, clientX: {}, clientY: {}, button: 0}}));
            }}
            return 'ok';
        }})()
        "#,
        x1, y1, x1, y1, x2, y2, x2, y2, x2, y2
    );
    eval_js(&page, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn browser_scroll(x: f64, y: f64, direction: String) -> Result<(), String> {
    validate_coords(&[("x", x), ("y", y)])?;
    let page = get_or_launch_page().await?;
    let (dx, dy) = match direction.as_str() {
        "up" => (0, -500),
        "down" => (0, 500),
        "left" => (-500, 0),
        "right" => (500, 0),
        _ => return Err(format!("Invalid direction: {}", direction)),
    };
    let js = format!(
        r#"
        (() => {{
            const el = document.elementFromPoint({}, {});
            if (el) {{
                el.dispatchEvent(new WheelEvent('wheel', {{bubbles: true, deltaX: {}, deltaY: {}}}));
            }} else {{
                window.scrollBy({}, {});
            }}
            return 'ok';
        }})()
        "#,
        x, y, dx, dy, dx, dy
    );
    eval_js(&page, &js).await?;
    Ok(())
}

// ── Keyboard ──

#[tauri::command]
pub async fn browser_type_text(text: String) -> Result<(), String> {
    let page = get_or_launch_page().await?;
    let text_json = serde_json::to_string(&text).map_err(|e| format!("JSON encode failed: {}", e))?;
    // Robust typing: dispatching only KeyboardEvents does NOT update an input's
    // value (events are isTrusted:false and browsers ignore them for value
    // mutation). We set the value via the NATIVE setter so React/Vue controlled
    // inputs also pick up the change, then fire input/change. contenteditable and
    // non-input targets fall back to inserting text / key events.
    let js = format!(
        r#"
        (() => {{
            const text = {};
            const el = document.activeElement || document.body;
            const tag = (el.tagName || '').toLowerCase();
            const isInput = tag === 'input' || tag === 'textarea';
            if (isInput) {{
                const proto = tag === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
                const newVal = (el.value || '') + text;
                if (setter) setter.call(el, newVal); else el.value = newVal;
                el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                return 'typed:input';
            }} else if (el.isContentEditable) {{
                document.execCommand && document.execCommand('insertText', false, text);
                el.dispatchEvent(new InputEvent('input', {{ bubbles: true, data: text }}));
                return 'typed:contenteditable';
            }} else {{
                for (const ch of text) {{
                    const opts = {{ key: ch, bubbles: true }};
                    el.dispatchEvent(new KeyboardEvent('keydown', opts));
                    el.dispatchEvent(new KeyboardEvent('keypress', opts));
                    el.dispatchEvent(new KeyboardEvent('keyup', opts));
                }}
                return 'typed:keys';
            }}
        }})()
        "#,
        text_json
    );
    eval_js(&page, &js).await?;
    Ok(())
}

#[tauri::command]
pub async fn browser_hotkey(keys: String) -> Result<(), String> {
    let page = get_or_launch_page().await?;
    let key_list: Vec<&str> = keys.split('+').collect();
    let ctrl = key_list.iter().any(|k| k.trim() == "ctrl");
    let shift = key_list.iter().any(|k| k.trim() == "shift");
    let alt = key_list.iter().any(|k| k.trim() == "alt");
    let meta = key_list.iter().any(|k| k.trim() == "meta" || k.trim() == "cmd");
    let main_key = key_list.last().unwrap_or(&"").trim();
    // Escape for JS string literal (single-quoted)
    let main_key_escaped = main_key.replace('\\', "\\\\").replace('\'', "\\'").replace('\n', "\\n").replace('\r', "\\r");

    let js = format!(
        r#"
        (() => {{
            const el = document.activeElement || document.body;
            el.dispatchEvent(new KeyboardEvent('keydown', {{key: '{}', ctrlKey: {}, shiftKey: {}, altKey: {}, metaKey: {}, bubbles: true}}));
            el.dispatchEvent(new KeyboardEvent('keyup', {{key: '{}', ctrlKey: {}, shiftKey: {}, altKey: {}, metaKey: {}, bubbles: true}}));
            return 'ok';
        }})()
        "#,
        main_key_escaped, ctrl, shift, alt, meta, main_key_escaped, ctrl, shift, alt, meta
    );
    eval_js(&page, &js).await?;
    Ok(())
}

// ── JS Eval ──

#[tauri::command]
pub async fn browser_evaluate(js: String) -> Result<String, String> {
    let page = get_or_launch_page().await?;
    let val = eval_js(&page, &js).await?;
    Ok(serde_json::to_string(&val).unwrap_or_default())
}

#[tauri::command]
pub async fn browser_get_content() -> Result<String, String> {
    let page = get_or_launch_page().await?;
    // Slice the outerHTML in JS to avoid pulling an unbounded string across
    // the CDP boundary. The caller sees a marker so they know it was clipped.
    let js = format!(
        "(() => {{ const s = document.documentElement.outerHTML; return s.length > {} ? s.slice(0, {}) + '<!-- [truncated] -->' : s; }})()",
        MAX_HTML_BYTES, MAX_HTML_BYTES
    );
    let val = eval_js(&page, &js).await?;
    Ok(val.as_str().unwrap_or("").to_string())
}

/// Return the visible text of the page (document.body.innerText) plus the title
/// and URL. Far more token-efficient than raw HTML or screenshots for letting an
/// agent understand page content.
#[tauri::command]
pub async fn browser_read_text() -> Result<String, String> {
    let page = get_or_launch_page().await?;
    let js = r#"
        (() => {
            const title = document.title || '';
            const url = window.location.href || '';
            const text = (document.body && document.body.innerText) ? document.body.innerText : '';
            return JSON.stringify({ title, url, text });
        })()
    "#;
    let val = eval_js(&page, js).await?;
    let raw = val.as_str().unwrap_or("{}");
    let parsed: Value = serde_json::from_str(raw).unwrap_or(json!({}));
    let title = parsed["title"].as_str().unwrap_or("");
    let url = parsed["url"].as_str().unwrap_or("");
    let text = parsed["text"].as_str().unwrap_or("");
    let truncated: String = text.chars().take(8000).collect();
    Ok(format!("[Page: {} — {}]\n{}{}", title, url, truncated, if text.chars().count() > 8000 { "\n...[truncated]" } else { "" }))
}

// ── Wait ──

#[tauri::command]
pub async fn browser_wait(seconds: f64) -> Result<(), String> {
    tokio::time::sleep(tokio::time::Duration::from_millis((seconds * 1000.0) as u64)).await;
    Ok(())
}

// ── Info ──

#[tauri::command]
pub async fn browser_get_screen_size() -> Result<(u32, u32), String> {
    let page = get_or_launch_page().await?;
    let val = eval_js(&page, "[window.innerWidth, window.innerHeight]").await?;
    Ok((
        val[0].as_u64().unwrap_or(1280) as u32,
        val[1].as_u64().unwrap_or(720) as u32,
    ))
}

#[tauri::command]
pub async fn browser_get_url() -> Result<String, String> {
    let page = get_or_launch_page().await?;
    let val = eval_js(&page, "window.location.href").await?;
    Ok(val.as_str().unwrap_or("").to_string())
}

#[tauri::command]
pub async fn browser_status() -> Result<BrowserStatus, String> {
    let status = BROWSER_STATUS.lock().await;
    Ok(status.clone())
}

// ── Kill / Cleanup ──

#[tauri::command]
pub async fn browser_kill() -> Result<(), String> {
    clear_browser_state().await;
    log::info!("Browser killed by user request");
    Ok(())
}

/// Synchronous cleanup entry point. Safe to call from a tokio runtime:
/// we use `try_lock` so a held lock returns immediately rather than
/// panicking via `blocking_lock`. If cleanup can't run right now (e.g.
/// another task is holding the lock during shutdown), we log a warning
/// and the next call will retry.
pub fn cleanup_browser_sync() {
    // Lock order: BROWSER first, then PAGE. (This function is a no-op if the
    // locks are held elsewhere — try_lock is non-blocking.)
    let mut browser_lock = match BROWSER.try_lock() {
        Ok(g) => g,
        Err(_) => {
            log::warn!("cleanup_browser_sync: BROWSER lock busy; will retry next call");
            return;
        }
    };
    let mut page_lock = match PAGE.try_lock() {
        Ok(g) => g,
        Err(_) => {
            log::warn!("cleanup_browser_sync: PAGE lock busy; will retry next call");
            return;
        }
    };
    *page_lock = None;
    *browser_lock = None;
    drop(page_lock);
    drop(browser_lock);
    if let Ok(mut s) = BROWSER_STATUS.try_lock() {
        s.status = "shutdown".to_string();
        s.has_browser = false;
        s.has_page = false;
    } else {
        log::warn!("cleanup_browser_sync: BROWSER_STATUS lock busy; will retry next call");
    }
}
