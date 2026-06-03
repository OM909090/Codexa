use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::command;
use enigo::{Mouse, Keyboard, Coordinate, Button, Direction, Key};

#[derive(Serialize, Deserialize)]
pub struct DesktopSetupInfo {
    pub available: bool,
    pub enigo: bool,
    pub wmctrl: bool,
    pub os: String,
    pub message: String,
}

pub fn check_desktop_setup() -> Result<DesktopSetupInfo, String> {
    let os = if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "unknown"
    };

    let enigo_ok = enigo::Enigo::new(&enigo::Settings::default()).is_ok();

    let wmctrl_ok = if os == "linux" {
        std::process::Command::new("wmctrl")
            .arg("--version")
            .output()
            .map(|o| o.status.success() || !o.stdout.is_empty())
            .unwrap_or(false)
    } else {
        true
    };

    let available = enigo_ok;
    let mut parts: Vec<String> = Vec::new();

    if enigo_ok {
        parts.push("enigo: OK (mouse/keyboard control)".into());
    } else {
        parts.push("enigo: MISSING (mouse/keyboard control unavailable)".into());
    }

    if os == "linux" {
        if wmctrl_ok {
            parts.push("wmctrl: OK (window management)".into());
        } else {
            parts.push("wmctrl: MISSING — install with: sudo apt install wmctrl".into());
        }
    }

    let message = if available {
        format!("Desktop control is READY.\nOS: {}\n\n{}", os, parts.join("\n"))
    } else {
        let install_hint = match os {
            "linux" => "\nTo fix:\n- Ensure the app has input permissions (X11/Wayland)\n- Install wmctrl: sudo apt install wmctrl\n- On Wayland, enigo may need additional permissions",
            "macos" => "\nTo fix:\n- Grant Accessibility permissions in System Preferences > Security & Privacy > Accessibility",
            "windows" => "\nTo fix:\n- Run the app as administrator if input simulation is blocked",
            _ => "",
        };
        format!("Desktop control is NOT fully available.\nOS: {}\n\n{}{}", os, parts.join("\n"), install_hint)
    };

    Ok(DesktopSetupInfo {
        available,
        enigo: enigo_ok,
        wmctrl: wmctrl_ok,
        os: os.into(),
        message,
    })
}

#[command]
pub async fn check_desktop_setup_cmd() -> Result<DesktopSetupInfo, String> {
    check_desktop_setup()
}

// ── Input simulation state ──

lazy_static::lazy_static! {
    static ref ENIGO: Mutex<Option<enigo::Enigo>> = Mutex::new(None);
}

fn get_enigo() -> Result<std::sync::MutexGuard<'static, Option<enigo::Enigo>>, String> {
    let mut guard = ENIGO.lock().map_err(|e| format!("Lock poisoned: {}", e))?;
    if guard.is_none() {
        *guard = Some(enigo::Enigo::new(&enigo::Settings::default()).map_err(|e| format!("Failed to init enigo: {}", e))?);
    }
    Ok(guard)
}

// ── Commands ──

#[command]
pub async fn screen_capture() -> Result<String, String> {
    let monitor = screenshots::Screen::all()
        .map_err(|e| format!("Failed to enumerate screens: {}", e))?
        .into_iter()
        .next()
        .ok_or_else(|| "No monitor found".to_string())?;

    let image = monitor
        .capture()
        .map_err(|e| format!("Failed to capture screen: {}", e))?;

    let mut buffer: Vec<u8> = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut buffer, image.width(), image.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header error: {}", e))?;
        writer
            .write_image_data(image.as_raw())
            .map_err(|e| format!("PNG write error: {}", e))?;
        writer.finish().map_err(|e| format!("PNG finish error: {}", e))?;
    }

    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(&buffer))
}

#[command]
pub async fn mouse_click(x: f64, y: f64) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;
    enigo
        .move_mouse(x as i32, y as i32, Coordinate::Abs)
        .map_err(|e| format!("Move failed: {}", e))?;
    enigo
        .button(Button::Left, Direction::Click)
        .map_err(|e| format!("Click failed: {}", e))?;
    Ok(())
}

#[command]
pub async fn mouse_move(x: f64, y: f64) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;
    enigo
        .move_mouse(x as i32, y as i32, Coordinate::Abs)
        .map_err(|e| format!("Move failed: {}", e))?;
    Ok(())
}

#[command]
pub async fn mouse_drag(x1: f64, y1: f64, x2: f64, y2: f64) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;

    enigo
        .move_mouse(x1 as i32, y1 as i32, Coordinate::Abs)
        .map_err(|e| format!("Move to start failed: {}", e))?;
    enigo
        .button(Button::Left, Direction::Press)
        .map_err(|e| format!("Press failed: {}", e))?;
    enigo
        .move_mouse(x2 as i32, y2 as i32, Coordinate::Abs)
        .map_err(|e| format!("Move to end failed: {}", e))?;
    enigo
        .button(Button::Left, Direction::Release)
        .map_err(|e| format!("Release failed: {}", e))?;
    Ok(())
}

#[command]
pub async fn key_press(key: String) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;

    let mapped = match key.as_str() {
        "enter" | "Return" => Key::Return,
        "tab" => Key::Tab,
        "escape" | "esc" => Key::Escape,
        "backspace" => Key::Backspace,
        "delete" | "del" => Key::Delete,
        "space" => Key::Space,
        "up" => Key::UpArrow,
        "down" => Key::DownArrow,
        "left" => Key::LeftArrow,
        "right" => Key::RightArrow,
        "home" => Key::Home,
        "end" => Key::End,
        "pageup" => Key::PageUp,
        "pagedown" => Key::PageDown,
        "f1" => Key::F1,
        "f2" => Key::F2,
        "f3" => Key::F3,
        "f4" => Key::F4,
        "f5" => Key::F5,
        "f6" => Key::F6,
        "f7" => Key::F7,
        "f8" => Key::F8,
        "f9" => Key::F9,
        "f10" => Key::F10,
        "f11" => Key::F11,
        "f12" => Key::F12,
        // Modifier combos like "ctrl+c", "ctrl+v"
        combo if combo.contains('+') => {
            let parts: Vec<&str> = combo.split('+').collect();
            let key_part = parts.last().ok_or("Invalid combo")?;
            let mut modifiers: Vec<Key> = Vec::new();
            for m in &parts[..parts.len()-1] {
                modifiers.push(match *m {
                    "ctrl" | "control" => Key::Control,
                    "alt" => Key::Alt,
                    "shift" => Key::Shift,
                    "meta" | "cmd" | "command" | "super" => Key::Meta,
                    _ => return Err(format!("Unknown modifier '{}'. Valid: ctrl, alt, shift, meta", m)),
                });
            }
            let main_key = match *key_part {
                "c" => Key::Unicode('c'),
                "v" => Key::Unicode('v'),
                "x" => Key::Unicode('x'),
                "z" => Key::Unicode('z'),
                "a" => Key::Unicode('a'),
                "s" => Key::Unicode('s'),
                "w" => Key::Unicode('w'),
                "f" => Key::Unicode('f'),
                "r" => Key::Unicode('r'),
                _ => Key::Unicode(key_part.chars().next().unwrap_or('a')),
            };
            for m in &modifiers {
                enigo.key(*m, Direction::Press).map_err(|e| format!("Modifier press failed: {}", e))?;
            }
            enigo.key(main_key, Direction::Click).map_err(|e| format!("Key click failed: {}", e))?;
            for m in modifiers.iter().rev() {
                enigo.key(*m, Direction::Release).map_err(|e| format!("Modifier release failed: {}", e))?;
            }
            return Ok(());
        }
        single if single.len() == 1 => Key::Unicode(single.chars().next().unwrap()),
        _ => return Err(format!("Unknown key: {}", key)),
    };

    enigo.key(mapped, Direction::Click).map_err(|e| format!("Key press failed: {}", e))?;
    Ok(())
}

#[command]
pub async fn type_text(text: String) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;
    enigo
        .text(&text)
        .map_err(|e| format!("Type text failed: {}", e))?;
    Ok(())
}

#[command]
pub async fn scroll(direction: String, amount: i32) -> Result<(), String> {
    let mut guard = get_enigo()?;
    let enigo = guard.as_mut().ok_or("Enigo not initialized")?;

    let distance = match direction.as_str() {
        "up" => amount,
        "down" => -amount,
        _ => return Err(format!("Invalid direction: {}. Use 'up' or 'down'.", direction)),
    };

    enigo
        .scroll(distance, enigo::Axis::Vertical)
        .map_err(|e| format!("Scroll failed: {}", e))?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub struct WindowInfo {
    pub title: String,
    pub id: u32,
}

#[command]
pub async fn get_window_list() -> Result<Vec<WindowInfo>, String> {
    use std::process::Command;

    // Use wmctrl on Linux to list windows
    let output = Command::new("wmctrl")
        .args(["-l"])
        .output()
        .map_err(|e| format!("wmctrl not found. Install with: sudo apt install wmctrl. Error: {}", e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut windows = Vec::new();

    for line in stdout.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(3, ' ').collect();
        if parts.len() >= 3 {
            let id_str = parts[0].trim_start_matches("0x");
            let id = u32::from_str_radix(id_str, 16).unwrap_or(0);
            let title = parts[2].to_string();
            windows.push(WindowInfo { title, id });
        }
    }

    Ok(windows)
}

#[command]
pub async fn focus_window(title: String) -> Result<(), String> {
    use std::process::Command;

    // Disallow shell metacharacters to prevent command injection in wmctrl -a
    let forbidden = ['&', ';', '|', '$', '`', '<', '>', '(', ')', '{', '}', '[', ']', '\\', '*', '?', '!', '~', '#', '%', '"', '\'', '\n', '\r'];
    for ch in forbidden {
        if title.contains(ch) {
            return Err(format!("Window title contains forbidden character '{}'", ch));
        }
    }

    let output = Command::new("wmctrl")
        .args(["-a", &title])
        .output()
        .map_err(|e| format!("Failed to focus window: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("wmctrl failed: {}", stderr));
    }

    Ok(())
}
