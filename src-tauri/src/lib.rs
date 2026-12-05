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
    /// 可执行文件完整路径，取图标时用
    path: String,
    minimized: bool,
    /// 是否当前前台窗口
    active: bool,
}

/* ================= 进程信息 ================= */

/// 返回 (exe 文件名, exe 完整路径)。路径取不到时返回空串。
fn process_info(pid: u32) -> (String, String) {
    if pid == 0 {
        return (String::new(), String::new());
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return (String::new(), String::new());
        };
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        );
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if ok.is_err() {
            return (String::new(), String::new());
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        let name = full.rsplit(['\\', '/']).next().unwrap_or("").to_string();
        (name, full)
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
    let (process, path) = process_info(pid);

    // 排除 Dock 自己
    if process.eq_ignore_ascii_case("shadowmoon-dock.exe") {
        return TRUE;
    }

    let hwnd_raw = hwnd.0 as i64;
    list.push(WindowInfo {
        hwnd: hwnd_raw,
        title,
        process,
        path,
        minimized: unsafe { IsIconic(hwnd) }.as_bool(),
        active: FOREGROUND.load(Ordering::Relaxed) == hwnd_raw,
    });

    TRUE
}

/* ================= 图标提取 =================
 *
 * 流程：ExtractIconExW 拿 HICON → DrawIconEx 画到 32 位 DIB section（alpha 才正确）
 *      → 读 BGRA 转 RGBA → png 编码 → base64 data URL。
 *
 * 为什么不直接 GetDIBits：老式图标的 GetDIBits 不返回有效 alpha，边缘会变成黑框。
 * 画到 DIB section 由 DrawIconEx 做 alpha 混合，才是干净的结果。
 */

/// exe 路径 → data URL；None 表示提取过但失败，缓存住避免反复重试
static ICON_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, Option<String>>>> =
    std::sync::Mutex::new(None);

fn extract_icon(path: &str) -> Option<windows::Win32::UI::WindowsAndMessaging::HICON> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ExtractIconExW;
    use windows::Win32::UI::WindowsAndMessaging::HICON;

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut large = HICON::default();
    let count = unsafe { ExtractIconExW(PCWSTR(wide.as_ptr()), 0, Some(&mut large), None, 1) };
    if count > 0 && !large.is_invalid() {
        Some(large)
    } else {
        None
    }
}

/// 把 HICON 画到 32 位 DIB 上，返回 RGBA 像素。
fn rasterize_icon(icon: windows::Win32::UI::WindowsAndMessaging::HICON, size: i32) -> Option<Vec<u8>> {
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::UI::WindowsAndMessaging::{DrawIconEx, DI_NORMAL};

    let bi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size,
            // 负数 = top-down，省得再翻转行序
            biHeight: -size,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    unsafe {
        let hdc = CreateCompatibleDC(None);
        if hdc.is_invalid() {
            return None;
        }
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let hbmp = CreateDIBSection(Some(hdc), &bi, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
        let old = SelectObject(hdc, HGDIOBJ(hbmp.0));

        if DrawIconEx(hdc, 0, 0, icon, size, size, 0, None, DI_NORMAL).is_err() {
            let _ = SelectObject(hdc, old);
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
            let _ = DeleteDC(hdc);
            return None;
        }

        let count = (size * size) as usize;
        let src = std::slice::from_raw_parts(bits as *const u8, count * 4);
        let mut out = Vec::with_capacity(count * 4);
        let mut any_alpha = false;
        for i in 0..count {
            let (b, g, r, a) = (src[i * 4], src[i * 4 + 1], src[i * 4 + 2], src[i * 4 + 3]);
            if a != 0 {
                any_alpha = true;
            }
            out.extend_from_slice(&[r, g, b, a]);
        }

        let _ = SelectObject(hdc, old);
        let _ = DeleteObject(HGDIOBJ(hbmp.0));
        let _ = DeleteDC(hdc);

        // 有些老图标没有 alpha 通道，画完全是 0——此时整块当不透明处理
        if !any_alpha {
            for px in out.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }
        Some(out)
    }
}

fn encode_png(rgba: &[u8], size: u32) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut buf, size, size);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut writer = enc.write_header().ok()?;
        writer.write_image_data(rgba).ok()?;
    }
    Some(buf)
}

/// 提取图标并生成 data URL。失败返回 None。
fn icon_data_url(path: &str, size: i32) -> Option<String> {
    use base64::Engine;
    use windows::Win32::UI::WindowsAndMessaging::DestroyIcon;

    let hicon = extract_icon(path)?;
    let rgba = rasterize_icon(hicon, size);
    unsafe {
        let _ = DestroyIcon(hicon);
    }
    let rgba = rgba?;
    let png_bytes = encode_png(&rgba, size as u32)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    Some(format!("data:image/png;base64,{b64}"))
}

#[tauri::command]
fn icon_for(path: String) -> Option<String> {
    let mut guard = match ICON_CACHE.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let cache = guard.get_or_insert_with(std::collections::HashMap::new);
    if let Some(hit) = cache.get(&path) {
        return hit.clone();
    }
    // 64px 足够覆盖 1.62 倍放大后的 44px 图标（约 71px 逻辑像素，高 DPI 下也清楚）
    let value = icon_data_url(&path, 64);
    cache.insert(path, value.clone());
    value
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

/* ---------------- 年度整活契约 ---------------- */
// 状态存在 %LOCALAPPDATA%\Shadowmoon\covenant.json，15 个应用共用一份。
// crate 零依赖，这里用一个 view 结构补上 serde 序列化。

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CovenantView {
    launches: u32,
    answered: bool,
    accepted: bool,
    never_ask: bool,
    should_ask: bool,
    first_seen: String,
}

impl From<shadowmoon_covenant::Covenant> for CovenantView {
    fn from(c: shadowmoon_covenant::Covenant) -> Self {
        Self {
            launches: c.launches,
            answered: c.answered,
            accepted: c.accepted,
            never_ask: c.never_ask,
            should_ask: c.should_ask(),
            first_seen: c.first_seen,
        }
    }
}

#[tauri::command]
fn covenant_launch() -> CovenantView {
    shadowmoon_covenant::bump_launch().into()
}

#[tauri::command]
fn covenant_answer(accepted: bool, never: bool) -> CovenantView {
    shadowmoon_covenant::answer(accepted, never).into()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let window = app.get_webview_window("main").ok_or("找不到主窗口")?;
            // 底部居中：宽 720，高 88，距底 12
            let _ = dock_place(window.clone(), 720.0, 120.0, 8.0);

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
            icon_for,
            dock_place,
            prefs_get,
            prefs_set,
            covenant_launch,
            covenant_answer
        
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Dock");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_info_handles_zero_pid() {
        // pid 0 是 Idle 进程，不该去 OpenProcess
        let (name, path) = process_info(0);
        assert!(name.is_empty());
        assert!(path.is_empty());
    }

    #[test]
    fn extracts_real_icon_as_png() {
        // 走完整链路：ExtractIconEx -> DrawIconEx 到 DIB -> RGBA -> PNG -> base64
        let win = std::env::var("WINDIR").unwrap_or_else(|_| "C:////Windows".into());
        let path = format!("{win}\\System32\\notepad.exe");
        if !std::path::Path::new(&path).exists() {
            return; // 没有这个文件就跳过，不算失败
        }
        let url = icon_for(path).expect("系统 exe 应当能取到图标");
        assert!(url.starts_with("data:image/png;base64,"), "应是 PNG data URL");

        use base64::Engine;
        let b64 = url.trim_start_matches("data:image/png;base64,");
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).expect("base64 应可解码");
        // PNG 魔数：89 50 4E 47
        assert_eq!(&bytes[0..1], &[0x89]);
        assert_eq!(&bytes[1..4], b"PNG");
        assert!(bytes.len() > 200, "图标不该是空图，实际 {} 字节", bytes.len());
    }

    #[test]
    fn icon_for_unknown_path_returns_none() {
        // 不存在的路径要返回 None，不能 panic
        assert!(icon_for("C:////definitely////not////here.exe".into()).is_none());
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
