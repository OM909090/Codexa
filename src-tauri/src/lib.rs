pub mod fs;
pub mod agent;
pub mod terminal;
pub mod settings;
pub mod desktop_control;
pub mod browser_control;
pub mod embedded_browser;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|_window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                terminal::cleanup_all_pty();
                browser_control::cleanup_browser_sync();
                fs::cleanup_all_watchers();
            }
        })
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fs::read_dir,
            fs::read_file,
            fs::write_file,
            fs::create_file,
            fs::create_directory,
            fs::delete_file_or_dir,
            fs::delete_directory_recursive,
            fs::rename_file,
            fs::search_files,
            fs::get_file_info,
            fs::watch_directory,
            fs::unwatch_directory,
            agent::execute_agent_tool,
            agent::build_agent_context,
            agent::compute_file_diff,
            agent::apply_file_diff,
            agent::set_project_root,
            agent::get_undo_stack,
            agent::undo_last_agent_edit,
            terminal::exec_terminal_command,
            terminal::spawn_terminal,
            terminal::pty_create,
            terminal::pty_write,
            terminal::pty_resize,
            terminal::pty_kill,
            settings::read_settings,
            settings::write_settings,
            desktop_control::check_desktop_setup_cmd,
            desktop_control::screen_capture,
            desktop_control::mouse_click,
            desktop_control::mouse_move,
            desktop_control::mouse_drag,
            desktop_control::key_press,
            desktop_control::type_text,
            desktop_control::scroll,
            desktop_control::get_window_list,
            desktop_control::focus_window,
            browser_control::browser_navigate,
            browser_control::browser_click,
            browser_control::browser_double_click,
            browser_control::browser_right_click,
            browser_control::browser_mouse_move,
            browser_control::browser_drag,
            browser_control::browser_scroll,
            browser_control::browser_type_text,
            browser_control::browser_hotkey,
            browser_control::browser_screenshot,
            browser_control::browser_evaluate,
            browser_control::browser_get_content,
            browser_control::browser_read_text,
            browser_control::browser_back,
            browser_control::browser_forward,
            browser_control::browser_refresh,
            browser_control::browser_wait,
            browser_control::browser_get_screen_size,
            browser_control::browser_get_url,
            browser_control::browser_status,
            browser_control::browser_kill,
            browser_control::browser_check_setup,
            embedded_browser::embedded_browser_show,
            embedded_browser::embedded_browser_hide,
            embedded_browser::embedded_browser_destroy,
            embedded_browser::embedded_browser_set_bounds,
            embedded_browser::embedded_browser_status,
            embedded_browser::embedded_browser_navigate,
            embedded_browser::embedded_browser_back,
            embedded_browser::embedded_browser_forward,
            embedded_browser::embedded_browser_refresh,
            embedded_browser::embedded_browser_get_url,
            embedded_browser::embedded_browser_eval,
            embedded_browser::embedded_browser_click,
            embedded_browser::embedded_browser_double_click,
            embedded_browser::embedded_browser_right_click,
            embedded_browser::embedded_browser_mouse_move,
            embedded_browser::embedded_browser_drag,
            embedded_browser::embedded_browser_scroll,
            embedded_browser::embedded_browser_type,
            embedded_browser::embedded_browser_hotkey,
            embedded_browser::embedded_browser_click_selector,
            embedded_browser::embedded_browser_click_text,
            embedded_browser::embedded_browser_type_in_selector,
            embedded_browser::embedded_browser_dom_summary,
            embedded_browser::embedded_browser_read_text,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| match event {
            // WindowEvent::Destroyed doesn't reliably fire on macOS, so the
            // primary cleanup path is the app-exit events. WindowEvent::Destroyed
            // is kept above as a fallback for individual window closes.
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                terminal::cleanup_all_pty();
                browser_control::cleanup_browser_sync();
                fs::cleanup_all_watchers();
            }
            _ => {}
        });
}
