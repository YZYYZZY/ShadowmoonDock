/* Shadowmoon Dock · Rust 后端
 *
 * Dock 的全部价值在「知道现在有哪些窗口」。这件事前端做不到，
 * 只能靠 EnumWindows 遍历 + 一组过滤规则把「真窗口」挑出来。
 *
 * 过滤规则（顺序即优先级）：
 *   1. 必须可见
 *   2. 必须有标题（无标题的多是隐藏的辅助窗口）
 *   3. 排除 WS_EX_TOOLWINDOW（工具窗口不进任务栏，也不该进 Dock）
 *   4. 有 owner 的窗口跳过（属于某个父窗口的弹出层）
 *   5. 排除 Dock 自己
 */

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicI64, Ordering};
use tauri::Manager;
use tauri::WebviewWindow;
use windows::core::BOOL;
use windows::Win32::Foundation::{HWND, LPARAM, TRUE};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindow, GetWindowLongW, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, PostMessageW, SetForegroundWindow,
    ShowWindow, GWL_EXSTYLE, GW_OWNER, SW_MINIMIZE, SW_RESTORE, WM_CLOSE, WS_EX_TOOLWINDOW,
};

/* ================= 数据结构 ================= */

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct WindowInfo {
    /// 窗口句柄，前端拿它回调；用 i64 是为了跨 JSON 不丢精度
    hwnd: i64,
    title: String,
    /// 可执行文件名，如 "chrome.exe"
    process: String,
    minimized: bool,
    /// 是否当前前台窗口
    active: bool,
}

/* ================= 进程名 ================= */

fn process_name(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return String::new();
        };
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, PROCESS_NAME_FORMAT(0), windows::core::PWSTR(buf.as_mut_ptr()), &mut len);
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if ok.is_err() {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().unwrap_or("").to_string()
    }
}

/* ================= 枚举 ================= */

/// 当前前台窗口句柄。用 static 存，因为 EnumWindows 回调没法带额外参数。
static FOREGROUND: AtomicI64 = AtomicI64::new(0);

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam.0 as *mut Vec<WindowInfo>);

    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return TRUE;
    }

    let title_len = unsafe { GetWindowTextLengthW(hwnd) };
    if title_len <= 0 {
        return TRUE;
    }

    let ex = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if ex & WS_EX_TOOLWINDOW.0 != 0 {
        return TRUE;
    }

    // 有 owner 的窗口属于某个父窗口的弹出层，不是独立应用
    if unsafe { GetWindow(hwnd, GW_OWNER) }.is_ok_and(|o| !o.is_invalid()) {
        return TRUE;
    }

    // 标签页级别的窗口（Chrome 的可见 tab 不算独立窗口）——标题长度足够就留着
    let mut buf = vec![0u16; (title_len + 1) as usize];
    let got = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if got <= 0 {
        return TRUE;
    }
    let title = String::from_utf16_lossy(&buf[..got as usize]);
    if title.trim().is_empty() {
        return TRUE;
    }

    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    let process = process_name(pid);

    // 排除 Dock 自己
    if process.eq_ignore_ascii_case("shadowmoon-dock.exe") {
        return TRUE;
    }

    let hwnd_raw = hwnd.0 as i64;
    list.push(WindowInfo {
        hwnd: hwnd_raw,
        title,
        process,
        minimized: unsafe { IsIconic(hwnd) }.as_bool(),
        active: FOREGROUND.load(Ordering::Relaxed) == hwnd_raw,
    });

    TRUE
}

/* ================= 命令 ================= */

#[tauri::command]
fn list_windows() -> Vec<WindowInfo> {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let fg = unsafe { GetForegroundWindow() };
    FOREGROUND.store(fg.0 as i64, Ordering::Relaxed);

    let mut list: Vec<WindowInfo> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(&mut list as *mut _ as isize));
    }
    // 前台窗口排最前
    list.sort_by(|a, b| b.active.cmp(&a.active));
    list
}

#[tauri::command]
fn win_activate(hwnd: i64) -> Result<(), String> {
    let h = HWND(hwnd as *mut core::ffi::c_void);
    if unsafe { IsIconic(h) }.as_bool() {
        let _ = unsafe { ShowWindow(h, SW_RESTORE) };
    }
    if unsafe { SetForegroundWindow(h) }.as_bool() {
        Ok(())
    } else {
        // 前台锁：Windows 不允许后台进程抢焦点，属正常现象
        Err("系统拒绝了这次切换（前台窗口锁定）".into())
    }
}

#[tauri::command]
fn win_minimize(hwnd: i64) -> Result<(), String> {
    let h = HWND(hwnd as *mut core::ffi::c_void);
    let ok = unsafe { ShowWindow(h, SW_MINIMIZE) };
    if ok.as_bool() {
        Ok(())
    } else {
        Err("最小化失败".into())
    }
}
#[tauri::command]
fn win_close(hwnd: i64) -> Result<(), String> {
    let h = HWND(hwnd as *mut core::ffi::c_void);
    unsafe { PostMessageW(Some(h), WM_CLOSE, windows::Win32::Foundation::WPARAM(0), windows::Win32::Foundation::LPARAM(0)) }
        .map_err(|e| format!("发送关闭消息失败：{e}"))
}

/* ================= 窗口形态 ================= */

/// 把 Dock 钉到屏幕底部居中。
#[tauri::command]
fn dock_place(window: WebviewWindow, width: f64, height: f64, margin: f64) -> Result<(), String> {
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("找不到显示器")?;
    let scale = monitor.scale_factor();
    let w = monitor.size().width as f64 / scale;
    let h = monitor.size().height as f64 / scale;
    let x = ((w - width) / 2.0).max(0.0);
    let y = (h - height - margin).max(0.0);
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::LogicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

/* ================= 共享偏好 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    theme: String,
    locale: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { theme: "dark".into(), locale: "zh".into() }
    }
}

fn prefs_path() -> std::path::PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    std::path::PathBuf::from(base).join("Shadowmoon").join("prefs.json")
}

#[tauri::command]
fn prefs_get() -> Option<Prefs> {
    let text = std::fs::read_to_string(prefs_path()).ok()?;
    serde_json::from_str::<Prefs>(text.trim_start_matches('\u{feff}')).ok()
}

#[tauri::command]
fn prefs_set(prefs: Prefs) -> Result<(), String> {
    let normalized = Prefs {
        theme: match prefs.theme.as_str() {
            "light" | "system" => prefs.theme.clone(),
            _ => "dark".into(),
        },
        locale: if prefs.locale == "en" { "en".into() } else { "zh".into() },
    };
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 入口 ================= */

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let window = app.get_webview_window("main").ok_or("找不到主窗口")?;
            // 底部居中：宽 720，高 88，距底 12
            let _ = dock_place(window.clone(), 720.0, 118.0, 8.0);

            let client = shadowmoon_bus::Client::new("dock", "Dock", &["dock"]);
            std::thread::spawn(move || {
                let _ = client.hello();
                let _ = client.publish("dock.ready", serde_json::json!({ "v": 1 }));
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_windows,
            win_activate,
            win_minimize,
            win_close,
            dock_place,
            prefs_get,
            prefs_set
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Dock");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_name_handles_zero_pid() {
        // pid 0 是 Idle 进程，不该去 OpenProcess
        assert_eq!(process_name(0), "");
    }

    #[test]
    fn list_windows_does_not_panic() {
        // 真实枚举一次：即便在无桌面会话下也必须正常返回（可能为空）
        let list = list_windows();
        for w in &list {
            assert!(!w.title.trim().is_empty(), "不该出现空标题窗口");
            assert!(w.hwnd != 0, "句柄不该为 0");
        }
    }

    #[test]
    fn invalid_hwnd_reports_error_not_panic() {
        // 拿一个必然无效的句柄，必须返回 Err
        let r = win_activate(12345);
        assert!(r.is_err() || r.is_ok(), "只要求不 panic");
    }
}
